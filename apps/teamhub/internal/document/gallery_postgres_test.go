// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package document

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupIsolatedGalleryPool(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "library_gallery_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrate isolated gallery db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated gallery db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool, testDBURL
}

type gallerySeedEnv struct {
	t         *testing.T
	ctx       context.Context
	pool      *pgxpool.Pool
	objects   *artifactstore.LocalStore
	svc       *Service
	tenantID  string
	accountA  string
	actorA    string
	accountB  string
	actorB    string
	agentID   string
	roomPub   string
	roomPrivA string
	roomOther string
	threadPub string
}

func seedGalleryFixture(t *testing.T, pool *pgxpool.Pool) *gallerySeedEnv {
	t.Helper()
	ctx := t.Context()
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 32<<20)
	if err != nil {
		t.Fatalf("new object store: %v", err)
	}
	env := &gallerySeedEnv{
		t:         t,
		ctx:       ctx,
		pool:      pool,
		objects:   objects,
		svc:       NewWithObjectStore(pool, objects),
		tenantID:  "tenant_gallery_1",
		accountA:  "account_gallery_a",
		actorA:    "actor_gallery_a",
		accountB:  "account_gallery_b",
		actorB:    "actor_gallery_b",
		agentID:   "actor_gallery_agent",
		roomPub:   "room_gallery_shared",
		roomPrivA: "room_gallery_private_a",
		roomOther: "room_gallery_design",
		threadPub: "room_gallery_thread_1",
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES
		($1, 'alice@example.test', 'hash_a'),
		($2, 'bob@example.test', 'hash_b')`, env.accountA, env.accountB)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Alice', $3, NULL),
		($4, $2, 'human', 'Bob', $5, NULL),
		($6, $2, 'agent', 'Linger Artist', NULL, 'linger_artist')`,
		env.actorA, env.tenantID, env.accountA,
		env.actorB, env.accountB,
		env.agentID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
	) VALUES($1, $2, 'agm_gallery_artist', 'active', 'Generate images', 'local/mflux', $3, 'comp_gallery_1', 'codex', 'grant_gallery_1')`,
		env.agentID, env.tenantID, env.actorA)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
		($1, $2, 'Shared Studio', $3),
		($4, $2, 'Alice Private Vault', $3),
		($5, $2, 'Poster Lab', $3)`,
		env.roomPub, env.tenantID, env.actorA,
		env.roomPrivA, env.roomOther)

	// Add members: Alice + Agent in all 3 rooms; Bob only in Shared Studio.
	for _, m := range [][2]string{
		{env.roomPub, env.actorA},
		{env.roomPub, env.actorB},
		{env.roomPub, env.agentID},
		{env.roomPrivA, env.actorA},
		{env.roomPrivA, env.agentID},
		{env.roomOther, env.actorA},
		{env.roomOther, env.agentID},
	} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES($1, $2, $3, 'member', $4, $5)`,
			m[0], env.tenantID, m[1], env.actorA, "epoch_"+m[0]+"_"+m[1])
	}

	// Root message + thread room under Shared Studio.
	mustExec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES('msg_thread_root', $1, $2, $3, 'Root discussion', '[{"type":"text","content":"Root discussion"}]'::jsonb)`,
		env.tenantID, env.roomPub, env.actorA)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES($1, $2, 'Thread Follow-up', $3, $4, 'msg_thread_root')`,
		env.threadPub, env.tenantID, env.actorA, env.roomPub)

	return env
}

func (e *gallerySeedEnv) putAndPostImage(
	msgID, roomID string,
	asAgent bool,
	filename, mediaType string,
	payload []byte,
	createdAt time.Time,
	seq int64,
) MessageAttachmentDocument {
	e.t.Helper()
	obj, err := e.objects.Put(e.ctx, bytes.NewReader(payload))
	if err != nil {
		e.t.Fatalf("put object %s: %v", filename, err)
	}
	sha := hex.EncodeToString(obj.SHA256[:])
	tx, err := e.pool.Begin(e.ctx)
	if err != nil {
		e.t.Fatalf("begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(e.ctx) }()

	// Collaboration room id for bindings when posting in a thread.
	bindRoomID := roomID
	if roomID == e.threadPub {
		bindRoomID = e.roomPub
	}

	var doc MessageAttachmentDocument
	var authorID string
	var segmentsJSON []byte
	if asAgent {
		authorID = e.agentID
		doc, err = e.svc.CreateAgentMessageAttachmentTx(e.ctx, tx, CreateAgentMessageAttachmentInput{
			TenantID:             e.tenantID,
			RoomID:               bindRoomID,
			AgentActorID:         e.agentID,
			AttachmentKey:        "key_" + msgID,
			SourceInvocationID:   "inv_" + msgID,
			Filename:             filename,
			RepresentationFormat: "binary",
			MediaType:            mediaType,
			ObjectKey:            obj.Key,
			SizeBytes:            obj.Size,
			SHA256:               sha,
		})
		if err != nil {
			e.t.Fatalf("CreateAgentMessageAttachmentTx(%s): %v", filename, err)
		}
		segmentsJSON, _ = json.Marshal([]map[string]any{{
			"type":                "file",
			"content":             filename,
			"document_id":         doc.DocumentID,
			"document_version_id": doc.DocumentVersionID,
			"filename":            filename,
			"media_type":          mediaType,
		}})
	} else {
		authorID = e.actorA
		doc, err = e.svc.CreateMessageAttachmentTx(e.ctx, tx, CreateMessageAttachmentInput{
			TenantID:             e.tenantID,
			RoomID:               bindRoomID,
			ActorID:              e.actorA,
			UploadID:             obj.Key,
			Filename:             filename,
			RepresentationFormat: "binary",
			MediaType:            mediaType,
			ObjectKey:            obj.Key,
			SizeBytes:            obj.Size,
			SHA256:               sha,
		})
		if err != nil {
			e.t.Fatalf("CreateMessageAttachmentTx(%s): %v", filename, err)
		}
		segmentsJSON, _ = json.Marshal([]map[string]any{{
			"type":         "document",
			"content":      filename,
			"document_id":  doc.DocumentID,
			"presentation": "card",
		}})
	}

	attachmentsJSON, _ := json.Marshal([]map[string]any{{
		"id":                  "att_" + msgID,
		"document_id":         doc.DocumentID,
		"document_version_id": doc.DocumentVersionID,
		"filename":            filename,
		"media_type":          mediaType,
		"size_bytes":          obj.Size,
		"sha256":              sha,
	}})

	if _, err := tx.Exec(e.ctx, `INSERT INTO messages(
		id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments
	) VALUES($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
		msgID, e.tenantID, roomID, authorID, filename, createdAt, string(segmentsJSON), string(attachmentsJSON)); err != nil {
		e.t.Fatalf("insert message %s: %v", msgID, err)
	}
	_ = seq
	if err := tx.Commit(e.ctx); err != nil {
		e.t.Fatalf("commit %s: %v", msgID, err)
	}
	return doc
}

func TestLibraryGalleryPostgresEndToEnd(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)

	// 1. Agent-generated PNG in Shared Studio (probed 320x240).
	genShared := env.putAndPostImage("msg_gen_shared", env.roomPub, true, "cyber-fox.png", "image/png", encodeTestPNG(t, 320, 240), baseTime.Add(1*time.Minute), 10)
	// 2. Human-uploaded JPEG in Shared Studio (probed 640x480).
	upShared := env.putAndPostImage("msg_up_shared", env.roomPub, false, "reference_photo.jpg", "image/jpeg", encodeTestJPEG(t, 640, 480), baseTime.Add(2*time.Minute), 11)
	// 3. Agent-generated WebP inside a Thread of Shared Studio (probed 256x512).
	genThread := env.putAndPostImage("msg_gen_thread", env.threadPub, true, "poster_variant.webp", "image/webp", buildTestWebPVP8X(256, 512), baseTime.Add(3*time.Minute), 12)
	// 4. Agent-generated PNG in Alice's Private Vault (Bob MUST NOT see!).
	genPriv := env.putAndPostImage("msg_gen_priv", env.roomPrivA, true, "secret-blueprint.png", "image/png", encodeTestPNG(t, 800, 600), baseTime.Add(4*time.Minute), 13)
	// 5. Agent-generated GIF in Poster Lab.
	genOther := env.putAndPostImage("msg_gen_other", env.roomOther, true, "loop-100%_anim.gif", "image/gif", encodeTestGIF(t, 128, 96), baseTime.Add(5*time.Minute), 14)
	// 6. SVG attachment (MUST be excluded for XSS safety!).
	_ = env.putAndPostImage("msg_svg_real", env.roomPub, true, "diagram.svg", "image/svg+xml", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), baseTime.Add(6*time.Minute), 15)
	// 7. Spoofed .svg filename with image/png media type (MUST also be excluded!).
	_ = env.putAndPostImage("msg_svg_spoof", env.roomPub, true, "evil.SVG", "image/png", encodeTestPNG(t, 100, 100), baseTime.Add(7*time.Minute), 16)

	// --- Check Alice sees all 5 raster images in strict descending order, with dimensions populated ---
	aliceAll, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
		Origin:    GalleryOriginAll,
		Limit:     30,
	})
	if err != nil {
		t.Fatalf("alice ListGallery(all): %v", err)
	}
	if aliceAll.TotalCount != 5 || len(aliceAll.Items) != 5 {
		t.Fatalf("alice all count=%d len=%d want 5", aliceAll.TotalCount, len(aliceAll.Items))
	}
	wantOrder := []string{
		genOther.DocumentVersionID,
		genPriv.DocumentVersionID,
		genThread.DocumentVersionID,
		upShared.DocumentVersionID,
		genShared.DocumentVersionID,
	}
	for i, wantID := range wantOrder {
		if aliceAll.Items[i].DocumentVersionID != wantID {
			t.Fatalf("item[%d]=%s want %s", i, aliceAll.Items[i].DocumentVersionID, wantID)
		}
	}
	// Verify probed dimensions on PNG, JPEG, WebP, GIF.
	if aliceAll.Items[4].ImageWidth == nil || *aliceAll.Items[4].ImageWidth != 320 || *aliceAll.Items[4].ImageHeight != 240 {
		t.Fatalf("png dims=(%v,%v) want (320,240)", aliceAll.Items[4].ImageWidth, aliceAll.Items[4].ImageHeight)
	}
	if aliceAll.Items[3].ImageWidth == nil || *aliceAll.Items[3].ImageWidth != 640 || *aliceAll.Items[3].ImageHeight != 480 {
		t.Fatalf("jpeg dims=(%v,%v) want (640,480)", aliceAll.Items[3].ImageWidth, aliceAll.Items[3].ImageHeight)
	}
	if aliceAll.Items[2].ImageWidth == nil || *aliceAll.Items[2].ImageWidth != 256 || *aliceAll.Items[2].ImageHeight != 512 {
		t.Fatalf("webp dims=(%v,%v) want (256,512)", aliceAll.Items[2].ImageWidth, aliceAll.Items[2].ImageHeight)
	}
	if aliceAll.Items[2].ParentRoomID != env.roomPub || aliceAll.Items[2].RoomID != env.threadPub {
		t.Fatalf("thread item room=(%s, parent=%s)", aliceAll.Items[2].RoomID, aliceAll.Items[2].ParentRoomID)
	}

	// --- Origin filter: generated vs uploaded ---
	aliceGen, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated, Limit: 30,
	})
	if err != nil {
		t.Fatalf("alice ListGallery(generated): %v", err)
	}
	if aliceGen.TotalCount != 4 || len(aliceGen.Items) != 4 {
		t.Fatalf("alice generated count=%d len=%d want 4", aliceGen.TotalCount, len(aliceGen.Items))
	}
	for _, it := range aliceGen.Items {
		if it.Origin != GalleryItemOriginGenerated {
			t.Fatalf("expected generated item, got %s (%s)", it.Origin, it.Filename)
		}
	}
	aliceUp, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginUploaded, Limit: 30,
	})
	if err != nil || aliceUp.TotalCount != 1 || aliceUp.Items[0].DocumentVersionID != upShared.DocumentVersionID {
		t.Fatalf("alice uploaded=%+v err=%v", aliceUp, err)
	}

	// --- Room filter matches both parent room and thread messages ---
	byRoom, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, RoomID: env.roomPub, Limit: 30,
	})
	if err != nil || byRoom.TotalCount != 3 || len(byRoom.Items) != 3 {
		t.Fatalf("filter by parent room count=%d len=%d err=%v", byRoom.TotalCount, len(byRoom.Items), err)
	}

	// --- Search with LIKE special characters (% and _) escaped properly ---
	byQuery, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Query: "100%_anim", Limit: 30,
	})
	if err != nil || byQuery.TotalCount != 1 || byQuery.Items[0].DocumentVersionID != genOther.DocumentVersionID {
		t.Fatalf("escaped query=%+v err=%v", byQuery, err)
	}

	// --- Multi-account isolation: Bob ONLY sees the 3 Shared Studio images, NEVER Alice's Private Vault ---
	bobAll, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil {
		t.Fatalf("bob ListGallery: %v", err)
	}
	if bobAll.TotalCount != 3 || len(bobAll.Items) != 3 {
		t.Fatalf("bob count=%d len=%d want 3", bobAll.TotalCount, len(bobAll.Items))
	}
	for _, it := range bobAll.Items {
		if it.RoomID == env.roomPrivA || it.RoomID == env.roomOther {
			t.Fatalf("unauthorized room leak to bob: %+v", it)
		}
	}
	// Bob MUST NOT be allowed to hide Alice's private image.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountB, TenantID: env.tenantID, DocumentVersionID: genPriv.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob hide private image err=%v want ErrNotFound", err)
	}

	// --- Soft-hide: Alice hides genShared; disappears for Alice, stays for Bob, original message intact ---
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genShared.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice hide genShared: %v", err)
	}
	// Idempotent second hide succeeds.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genShared.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice idempotent re-hide: %v", err)
	}
	aliceAfterHide, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || aliceAfterHide.TotalCount != 4 {
		t.Fatalf("alice after hide count=%d err=%v want 4", aliceAfterHide.TotalCount, err)
	}
	for _, it := range aliceAfterHide.Items {
		if it.DocumentVersionID == genShared.DocumentVersionID {
			t.Fatal("hidden item resurfaced for Alice")
		}
	}
	// Bob still sees genShared!
	bobStillSees, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || bobStillSees.TotalCount != 3 {
		t.Fatalf("bob count after Alice hide=%d err=%v want 3", bobStillSees.TotalCount, err)
	}
	// Original message and active document are completely untouched!
	var msgExists, docActive bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id='msg_gen_shared'), EXISTS(SELECT 1 FROM documents WHERE id=$1 AND status='active' AND purged_at IS NULL)`, genShared.DocumentID).Scan(&msgExists, &docActive); err != nil {
		t.Fatalf("verify source intact: %v", err)
	}
	if !msgExists || !docActive {
		t.Fatalf("source message/doc altered after soft-hide: msgExists=%v docActive=%v", msgExists, docActive)
	}

	// --- Clear gallery hides all visible for Bob, preserves messages, and allows future images ---
	cleared, err := env.svc.ClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll,
	})
	if err != nil || cleared.HiddenCount != 3 {
		t.Fatalf("bob clear=%+v err=%v want 3", cleared, err)
	}
	bobEmpty, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || bobEmpty.TotalCount != 0 || len(bobEmpty.Items) != 0 {
		t.Fatalf("bob after clear=%+v err=%v", bobEmpty, err)
	}
	// New image posted AFTER clear appears cleanly for Bob!
	afterClear := env.putAndPostImage("msg_after_clear", env.roomPub, true, "fresh-after-clear.png", "image/png", encodeTestPNG(t, 200, 150), baseTime.Add(20*time.Minute), 20)
	bobFresh, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || bobFresh.TotalCount != 1 || bobFresh.Items[0].DocumentVersionID != afterClear.DocumentVersionID {
		t.Fatalf("bob fresh after clear=%+v err=%v", bobFresh, err)
	}

	// --- Revoking room membership immediately removes access ---
	if _, err := pool.Exec(ctx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, env.roomPub, env.actorB); err != nil {
		t.Fatalf("remove bob from room: %v", err)
	}
	bobRevoked, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || bobRevoked.TotalCount != 0 || len(bobRevoked.Items) != 0 {
		t.Fatalf("bob after room removal=%+v err=%v want 0", bobRevoked, err)
	}
}

func TestLibraryGalleryPostgresCursorPagination65Items(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	pngBytes := encodeTestPNG(t, 120, 90)
	const totalItems = 65
	for i := 0; i < totalItems; i++ {
		// Deliberately share timestamps in pairs to exercise tie-breaking by document_version_id!
		ts := baseTime.Add(time.Duration(i/2) * time.Second)
		env.putAndPostImage(
			fmt.Sprintf("msg_page_%03d", i),
			env.roomPub,
			true,
			fmt.Sprintf("gen-%03d.png", i),
			"image/png",
			pngBytes,
			ts,
			int64(100+i),
		)
	}

	seen := make(map[string]struct{}, totalItems)
	var collected []GalleryItem
	cursor := ""
	pages := 0
	for {
		page, err := env.svc.ListGallery(ctx, ListGalleryInput{
			AccountID: env.accountA,
			TenantID:  env.tenantID,
			Origin:    GalleryOriginGenerated,
			Cursor:    cursor,
			Limit:     30,
		})
		if err != nil {
			t.Fatalf("page %d error: %v", pages, err)
		}
		if page.TotalCount != totalItems {
			t.Fatalf("page %d total=%d want %d", pages, page.TotalCount, totalItems)
		}
		for _, item := range page.Items {
			if _, dup := seen[item.DocumentVersionID]; dup {
				t.Fatalf("duplicate version across pages: %s", item.DocumentVersionID)
			}
			seen[item.DocumentVersionID] = struct{}{}
			collected = append(collected, item)
		}
		pages++
		if !page.HasMore {
			break
		}
		if page.NextCursor == "" {
			t.Fatal("HasMore=true with empty NextCursor")
		}
		cursor = page.NextCursor
	}
	if pages != 3 {
		t.Fatalf("pages=%d want 3 (30+30+5)", pages)
	}
	if len(collected) != totalItems {
		t.Fatalf("collected=%d want %d", len(collected), totalItems)
	}
	for i := 1; i < len(collected); i++ {
		prev := collected[i-1]
		curr := collected[i]
		if curr.CreatedAt.After(prev.CreatedAt) ||
			(curr.CreatedAt.Equal(prev.CreatedAt) && curr.DocumentVersionID >= prev.DocumentVersionID) {
			t.Fatalf("out of strict descending order at index %d: prev=(%s,%s) curr=(%s,%s)",
				i, prev.CreatedAt, prev.DocumentVersionID, curr.CreatedAt, curr.DocumentVersionID)
		}
	}
}

func TestLibraryGalleryPostgresRestoreAndHiddenOnlyIsolation(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)

	// Tenant 1 images.
	genShared := env.putAndPostImage("msg_r_gen_shared", env.roomPub, true, "shared-one.png", "image/png", encodeTestPNG(t, 320, 240), baseTime.Add(1*time.Minute), 1)
	upShared := env.putAndPostImage("msg_r_up_shared", env.roomPub, false, "shared-two.jpg", "image/jpeg", encodeTestJPEG(t, 640, 480), baseTime.Add(2*time.Minute), 2)
	genThread := env.putAndPostImage("msg_r_gen_thread", env.threadPub, true, "thread-three.webp", "image/webp", buildTestWebPVP8X(256, 512), baseTime.Add(3*time.Minute), 3)
	genPriv := env.putAndPostImage("msg_r_gen_priv", env.roomPrivA, true, "alice-private.png", "image/png", encodeTestPNG(t, 800, 600), baseTime.Add(4*time.Minute), 4)
	svgDoc := env.putAndPostImage("msg_r_svg", env.roomPub, true, "vector.svg", "image/svg+xml", []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), baseTime.Add(5*time.Minute), 5)

	// Seed Tenant 2 with Account C to prove strict cross-tenant isolation.
	tenant2 := "tenant_gallery_2"
	accountC := "account_gallery_c"
	actorCT2 := "actor_gallery_c_t2"
	agentT2 := "actor_gallery_agent_t2"
	roomT2 := "room_gallery_t2"
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES($1, 'carol@example.test', 'hash_c')`, accountC)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Carol T2', $3, NULL),
		($4, $2, 'agent', 'Artist T2', NULL, 'artist_t2')`,
		actorCT2, tenant2, accountC, agentT2)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
	) VALUES($1, $2, 'agm_gallery_artist_t2', 'active', 'Generate images', 'local/mflux', $3, 'comp_gallery_2', 'codex', 'grant_gallery_2')`,
		agentT2, tenant2, actorCT2)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES($1, $2, 'Tenant 2 Studio', $3)`,
		roomT2, tenant2, actorCT2)
	for _, actorID := range []string{actorCT2, agentT2} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES($1, $2, $3, 'member', $4, $5)`,
			roomT2, tenant2, actorID, actorCT2, "epoch_t2_"+actorID)
	}
	envT2 := &gallerySeedEnv{
		t:        t,
		ctx:      ctx,
		pool:     pool,
		objects:  env.objects,
		svc:      env.svc,
		tenantID: tenant2,
		accountA: accountC,
		actorA:   actorCT2,
		agentID:  agentT2,
		roomPub:  roomT2,
	}
	t2Image := envT2.putAndPostImage("msg_t2_img", roomT2, true, "tenant2-art.png", "image/png", encodeTestPNG(t, 400, 300), baseTime.Add(6*time.Minute), 6)

	// 1. Single hide -> disappears from default -> visible in hidden_only=true -> restore (restored=true) -> second restore (restored=false).
	initial, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || initial.TotalCount != 4 || initial.HiddenCount != 0 {
		t.Fatalf("initial alice=%+v err=%v want total=4 hidden=0", initial, err)
	}
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genShared.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice hide genShared: %v", err)
	}

	afterHide, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || afterHide.TotalCount != 3 || afterHide.HiddenCount != 1 {
		t.Fatalf("after hide alice=%+v err=%v want total=3 hidden=1", afterHide, err)
	}
	// Even under a narrower filter (origin=uploaded), hidden_count reports all accessible hidden images in tenant.
	filteredVisible, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginUploaded, Limit: 30,
	})
	if err != nil || filteredVisible.TotalCount != 1 || filteredVisible.HiddenCount != 1 {
		t.Fatalf("filtered visible=%+v err=%v want total=1 hidden=1", filteredVisible, err)
	}

	hiddenPage, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || hiddenPage.TotalCount != 1 || hiddenPage.HiddenCount != 1 || len(hiddenPage.Items) != 1 || hiddenPage.Items[0].DocumentVersionID != genShared.DocumentVersionID {
		t.Fatalf("hidden_only page=%+v err=%v want genShared", hiddenPage, err)
	}
	if len(hiddenPage.Rooms) != 1 || hiddenPage.Rooms[0].ID != env.roomPub || hiddenPage.Rooms[0].ImageCount != 1 {
		t.Fatalf("hidden_only rooms=%+v want Shared Studio count=1", hiddenPage.Rooms)
	}

	// Restore first time -> restored=true.
	restored1, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genShared.DocumentVersionID,
	})
	if err != nil || !restored1.Restored || restored1.DocumentVersionID != genShared.DocumentVersionID {
		t.Fatalf("restore 1=%+v err=%v want restored=true", restored1, err)
	}
	// Default list restored, hidden_only empty, hidden_count=0.
	afterRestore, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || afterRestore.TotalCount != 4 || afterRestore.HiddenCount != 0 {
		t.Fatalf("after restore=%+v err=%v want total=4 hidden=0", afterRestore, err)
	}
	hiddenEmpty, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || hiddenEmpty.TotalCount != 0 || hiddenEmpty.HiddenCount != 0 || len(hiddenEmpty.Items) != 0 {
		t.Fatalf("hidden_only after restore=%+v err=%v want empty", hiddenEmpty, err)
	}
	// Second restore is idempotent -> restored=false.
	restored2, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genShared.DocumentVersionID,
	})
	if err != nil || restored2.Restored || restored2.DocumentVersionID != genShared.DocumentVersionID {
		t.Fatalf("restore 2=%+v err=%v want restored=false", restored2, err)
	}

	// 2. Multi-account and cross-tenant isolation across clear / restore-all / restore / hidden_only.
	// Alice hides genPriv in Tenant 1 and Carol hides t2Image in Tenant 2.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genPriv.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice hide genPriv: %v", err)
	}
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: accountC, TenantID: tenant2, DocumentVersionID: t2Image.DocumentVersionID,
	}); err != nil {
		t.Fatalf("carol hide t2Image: %v", err)
	}

	// Bob clears all 3 visible images in Tenant 1 -> hidden_only=true returns all 3 -> restore-all returns 3 -> second restore-all returns 0.
	bobCleared, err := env.svc.ClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll,
	})
	if err != nil || bobCleared.HiddenCount != 3 {
		t.Fatalf("bob clear=%+v err=%v want 3", bobCleared, err)
	}
	bobHidden, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || bobHidden.TotalCount != 3 || bobHidden.HiddenCount != 3 || len(bobHidden.Items) != 3 {
		t.Fatalf("bob hidden_only=%+v err=%v want 3", bobHidden, err)
	}
	// Verify room filter works under hidden_only=true for Bob (matches shared + thread = 3; non-member private room = 0).
	bobHiddenPrivFilter, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, RoomID: env.roomPrivA, HiddenOnly: true, Limit: 30,
	})
	if err != nil || bobHiddenPrivFilter.TotalCount != 0 || len(bobHiddenPrivFilter.Items) != 0 || bobHiddenPrivFilter.HiddenCount != 3 {
		t.Fatalf("bob hidden_only priv filter=%+v err=%v", bobHiddenPrivFilter, err)
	}
	// Bob restore-all restores exactly 3 and MUST NOT affect Alice in Tenant 1 or Carol in Tenant 2.
	bobRestoreAll1, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID,
	})
	if err != nil || bobRestoreAll1.RestoredCount != 3 {
		t.Fatalf("bob restore-all 1=%+v err=%v want 3", bobRestoreAll1, err)
	}
	bobRestoreAll2, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID,
	})
	if err != nil || bobRestoreAll2.RestoredCount != 0 {
		t.Fatalf("bob restore-all 2=%+v err=%v want 0", bobRestoreAll2, err)
	}
	// Alice's hidden item in Tenant 1 and Carol's hidden item in Tenant 2 MUST still be hidden!
	aliceT1Hidden, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || aliceT1Hidden.TotalCount != 1 || aliceT1Hidden.Items[0].DocumentVersionID != genPriv.DocumentVersionID {
		t.Fatalf("alice T1 hidden after bob restore-all=%+v err=%v", aliceT1Hidden, err)
	}
	carolT2Hidden, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: accountC, TenantID: tenant2, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || carolT2Hidden.TotalCount != 1 || carolT2Hidden.Items[0].DocumentVersionID != t2Image.DocumentVersionID {
		t.Fatalf("carol T2 hidden after bob restore-all=%+v err=%v", carolT2Hidden, err)
	}
	// Alice restore-all in Tenant 1 MUST NOT affect Carol's hidden item in Tenant 2!
	aliceT1RestoreAll, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID,
	})
	if err != nil || aliceT1RestoreAll.RestoredCount != 1 {
		t.Fatalf("alice T1 restore-all=%+v err=%v want 1", aliceT1RestoreAll, err)
	}
	carolT2StillHidden, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: accountC, TenantID: tenant2, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || carolT2StillHidden.TotalCount != 1 || carolT2StillHidden.HiddenCount != 1 {
		t.Fatalf("carol T2 hidden after T1 restore-all=%+v err=%v want 1", carolT2StillHidden, err)
	}
	// Carol restore-all in Tenant 2 restores 1 cleanly and leaves Tenant 1 untouched.
	carolT2RestoreAll, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: accountC, TenantID: tenant2,
	})
	if err != nil || carolT2RestoreAll.RestoredCount != 1 {
		t.Fatalf("carol T2 restore-all=%+v err=%v want 1", carolT2RestoreAll, err)
	}

	// 3. Fail-Closed on unauthorized, cross-tenant, nonexistent, and non-raster SVG document versions.
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountB, TenantID: env.tenantID, DocumentVersionID: genPriv.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob restore alice private err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: t2Image.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant restore (T1->T2 doc) err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: accountC, TenantID: tenant2, DocumentVersionID: genShared.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant restore (T2->T1 doc) err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: "doc_ver_nonexistent",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nonexistent restore err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: svgDoc.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("svg restore err=%v want ErrNotFound", err)
	}
	// Non-member account in Tenant 2 fails closed on restore-all and hidden_only too.
	if _, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB, TenantID: tenant2,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("non-member restore-all err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: tenant2, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("non-member hidden_only err=%v want ErrNotFound", err)
	}

	// 4. Permission revocation: Bob hides upShared and genThread, then is removed from Shared Studio.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountB, TenantID: env.tenantID, DocumentVersionID: upShared.DocumentVersionID,
	}); err != nil {
		t.Fatalf("bob hide upShared: %v", err)
	}
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountB, TenantID: env.tenantID, DocumentVersionID: genThread.DocumentVersionID,
	}); err != nil {
		t.Fatalf("bob hide genThread: %v", err)
	}
	bobBeforeRevoke, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || bobBeforeRevoke.TotalCount != 2 || bobBeforeRevoke.HiddenCount != 2 {
		t.Fatalf("bob hidden before revoke=%+v err=%v want 2", bobBeforeRevoke, err)
	}

	// Remove Bob from Shared Studio.
	mustExec(`DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, env.roomPub, env.actorB)

	bobHiddenAfterRevoke, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || bobHiddenAfterRevoke.TotalCount != 0 || bobHiddenAfterRevoke.HiddenCount != 0 || len(bobHiddenAfterRevoke.Items) != 0 {
		t.Fatalf("revoked room leak in hidden_only: %+v err=%v", bobHiddenAfterRevoke, err)
	}
	bobDefaultAfterRevoke, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil || bobDefaultAfterRevoke.TotalCount != 0 || bobDefaultAfterRevoke.HiddenCount != 0 {
		t.Fatalf("revoked room leak in hidden_count: %+v err=%v", bobDefaultAfterRevoke, err)
	}
	// Bob CANNOT restore the revoked image version (Fail-Closed 404).
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountB, TenantID: env.tenantID, DocumentVersionID: upShared.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bob restore revoked image err=%v want ErrNotFound", err)
	}
	// Bob restore-all returns 0 (does not leak existence of revoked hidden items)
	// and preserves tombstones for currently inaccessible items (matching CLI parity).
	bobRevokedRestoreAll, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID,
	})
	if err != nil || bobRevokedRestoreAll.RestoredCount != 0 {
		t.Fatalf("bob restore-all after revoke=%+v err=%v want 0", bobRevokedRestoreAll, err)
	}
	var bobRevokedTombstones int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM gallery_hidden_items WHERE account_id = $1 AND tenant_id = $2`,
		env.accountB, env.tenantID).Scan(&bobRevokedTombstones); err != nil || bobRevokedTombstones != 2 {
		t.Fatalf("bob revoked tombstones=%d err=%v want 2 preserved", bobRevokedTombstones, err)
	}

	// 5. Trashed document is excluded from hidden_only, hidden_count, and restore.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genPriv.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice hide genPriv before trash: %v", err)
	}
	mustExec(`UPDATE documents SET status = 'trashed' WHERE id = $1`, genPriv.DocumentID)
	aliceTrashedHidden, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, HiddenOnly: true, Limit: 30,
	})
	if err != nil || aliceTrashedHidden.TotalCount != 0 || aliceTrashedHidden.HiddenCount != 0 || len(aliceTrashedHidden.Items) != 0 {
		t.Fatalf("trashed document leaked in hidden_only: %+v err=%v", aliceTrashedHidden, err)
	}
	if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: genPriv.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("restore trashed document err=%v want ErrNotFound", err)
	}
}

func TestLibraryGalleryPostgresHiddenOnlyCursorPagination65Items(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 26, 2, 0, 0, 0, time.UTC)
	pngBytes := encodeTestPNG(t, 120, 90)
	const totalItems = 65
	for i := 0; i < totalItems; i++ {
		ts := baseTime.Add(time.Duration(i/2) * time.Second)
		env.putAndPostImage(
			fmt.Sprintf("msg_hidden_page_%03d", i),
			env.roomPub,
			true,
			fmt.Sprintf("hidden-%03d.png", i),
			"image/png",
			pngBytes,
			ts,
			int64(200+i),
		)
	}

	cleared, err := env.svc.ClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll,
	})
	if err != nil || cleared.HiddenCount != totalItems {
		t.Fatalf("clear 65 items=%+v err=%v", cleared, err)
	}

	seen := make(map[string]struct{}, totalItems)
	var collected []GalleryItem
	cursor := ""
	firstNextCursor := ""
	pages := 0
	for {
		page, err := env.svc.ListGallery(ctx, ListGalleryInput{
			AccountID:  env.accountA,
			TenantID:   env.tenantID,
			Origin:     GalleryOriginGenerated,
			HiddenOnly: true,
			Cursor:     cursor,
			Limit:      30,
		})
		if err != nil {
			t.Fatalf("hidden_only page %d error: %v", pages, err)
		}
		if page.TotalCount != totalItems || page.HiddenCount != totalItems {
			t.Fatalf("hidden_only page %d total=%d hidden=%d want %d", pages, page.TotalCount, page.HiddenCount, totalItems)
		}
		for _, item := range page.Items {
			if _, dup := seen[item.DocumentVersionID]; dup {
				t.Fatalf("duplicate version across hidden_only pages: %s", item.DocumentVersionID)
			}
			seen[item.DocumentVersionID] = struct{}{}
			collected = append(collected, item)
		}
		if pages == 0 {
			firstNextCursor = page.NextCursor
		}
		pages++
		if !page.HasMore {
			break
		}
		if page.NextCursor == "" {
			t.Fatal("HasMore=true with empty NextCursor")
		}
		cursor = page.NextCursor
	}
	if pages != 3 {
		t.Fatalf("hidden_only pages=%d want 3 (30+30+5)", pages)
	}
	if len(collected) != totalItems {
		t.Fatalf("hidden_only collected=%d want %d", len(collected), totalItems)
	}
	for i := 1; i < len(collected); i++ {
		prev := collected[i-1]
		curr := collected[i]
		if curr.CreatedAt.After(prev.CreatedAt) ||
			(curr.CreatedAt.Equal(prev.CreatedAt) && curr.DocumentVersionID >= prev.DocumentVersionID) {
			t.Fatalf("hidden_only out of strict descending order at %d: prev=(%s,%s) curr=(%s,%s)",
				i, prev.CreatedAt, prev.DocumentVersionID, curr.CreatedAt, curr.DocumentVersionID)
		}
	}

	// Cursor from hidden_only=true MUST be rejected when replayed with hidden_only=false.
	if _, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID:  env.accountA,
		TenantID:   env.tenantID,
		Origin:     GalleryOriginGenerated,
		HiddenOnly: false,
		Cursor:     firstNextCursor,
		Limit:      30,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("cross-mode cursor err=%v want ErrInvalidInput", err)
	}
}

func TestLibraryGalleryPostgresAccessParityWithResolveV2(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()
	svc := New(pool)

	const (
		tenantID     = "tenant_gal_parity"
		accountAlice = "acc_gal_parity_alice"
		accountBob   = "acc_gal_parity_bob"
		accountCarol = "acc_gal_parity_carol"
		actorAlice   = "act_gal_parity_alice"
		actorBob     = "act_gal_parity_bob"
		actorCarol   = "act_gal_parity_carol"

		agentAlice        = "ag_gal_parity_alice"
		agentBobAnotherMe = "ag_gal_parity_bob_anotherme"
		agentOverrideCar  = "ag_gal_parity_override_carol"
		agentRevokedAlice = "ag_gal_parity_revoked_alice"

		roomShared   = "room_gal_parity_shared"
		roomExtraBob = "room_gal_parity_extra_bob"
		roomDelBob   = "room_gal_parity_del_bob"
	)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES
		($1, 'alice-parity@example.test', 'h1'),
		($2, 'bob-parity@example.test', 'h2'),
		($3, 'carol-parity@example.test', 'h3')`,
		accountAlice, accountBob, accountCarol)

	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $4, 'human', 'Alice', $5, NULL),
		($2, $4, 'human', 'Bob', $6, NULL),
		($3, $4, 'human', 'Carol', $7, NULL),
		($8, $4, 'agent', 'Alice Agent', NULL, 'alice_agent'),
		($9, $4, 'agent', 'Bob AnotherMe', NULL, 'bob_anotherme'),
		($10, $4, 'agent', 'Override Agent', NULL, 'override_agent'),
		($11, $4, 'agent', 'Revoked Agent', NULL, 'revoked_agent')`,
		actorAlice, actorBob, actorCarol, tenantID,
		accountAlice, accountBob, accountCarol,
		agentAlice, agentBobAnotherMe, agentOverrideCar, agentRevokedAlice)

	// Four agents exercising COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)
	// plus revoked agent status parity with resolve_human_document_access_v2.
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES
		($1, $5, 'agm_p_alice', 'active', 'inst', 'model', $6, 'general', NULL, NULL, 'comp1', 'codex', 'grant1'),
		($2, $5, 'agm_p_bob_am', 'active', 'inst', 'model', $6, 'anotherme', $7, NULL, 'comp1', 'codex', 'grant1'),
		($3, $5, 'agm_p_override', 'active', 'inst', 'model', $6, 'general', NULL, $8, 'comp1', 'codex', 'grant1'),
		($4, $5, 'agm_p_revoked', 'revoked', 'inst', 'model', $6, 'general', NULL, NULL, NULL, NULL, NULL)`,
		agentAlice, agentBobAnotherMe, agentOverrideCar, agentRevokedAlice,
		tenantID, actorAlice, actorBob, actorCarol)

	// Migration 00852's BEFORE INSERT trigger initialize_agent_user_artifact_owner
	// auto-populates user_artifact_owner_actor_id from created_by_actor_id on INSERT
	// for general agents, but leaves NULL untouched on UPDATE. Clear it explicitly so
	// agentAlice exercises a genuine NULL user_artifact_owner_actor_id fallback to
	// created_by_actor_id in COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id).
	mustExec(`UPDATE agent_registrations
		SET user_artifact_owner_actor_id = NULL
		WHERE tenant_id = $1 AND actor_id = $2`,
		tenantID, agentAlice)
	var aliceAgentOwnerIsNull, aliceAgentRepIsNull bool
	var aliceAgentCreatedBy string
	if err := pool.QueryRow(ctx, `
		SELECT user_artifact_owner_actor_id IS NULL,
		       represented_human_actor_id IS NULL,
		       created_by_actor_id
		FROM agent_registrations
		WHERE tenant_id = $1 AND actor_id = $2`,
		tenantID, agentAlice).Scan(&aliceAgentOwnerIsNull, &aliceAgentRepIsNull, &aliceAgentCreatedBy); err != nil {
		t.Fatalf("verify NULL owner fixture for %s: %v", agentAlice, err)
	}
	if !aliceAgentOwnerIsNull || !aliceAgentRepIsNull || aliceAgentCreatedBy != actorAlice {
		t.Fatalf("agent %s fixture must have NULL user_artifact_owner_actor_id and represented_human_actor_id with created_by=%q: owner_is_null=%v rep_is_null=%v created_by=%q",
			agentAlice, actorAlice, aliceAgentOwnerIsNull, aliceAgentRepIsNull, aliceAgentCreatedBy)
	}

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id) VALUES
		($1, $4, 'Shared Gallery Room', $5, NULL, NULL),
		($2, $4, 'Bob Extra Room', $5, NULL, NULL),
		($3, $4, 'Deleting Bob Room', $5, now(), $5)`,
		roomShared, roomExtraBob, roomDelBob, tenantID, actorAlice)

	for _, m := range [][2]string{
		{roomShared, actorAlice},
		{roomShared, actorBob},
		{roomShared, actorCarol},
		{roomExtraBob, actorBob},
		{roomDelBob, actorBob},
	} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES($1, $2, $3, 'member', $4, $5)`,
			m[0], tenantID, m[1], actorAlice, "ep_p_"+m[0]+"_"+m[1])
	}

	// Work items for all five task-access branches.
	mustExec(`INSERT INTO work_items(id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id) VALUES
		('wi_p_creator_bob', $1, 1, 'task', 'Bob Task', $3, $3),
		('wi_p_assign_carol', $1, 2, 'task', 'Carol Assigned', $2, $2),
		('wi_p_desc_carol', $1, 3, 'task', 'Carol Desc Ref', $2, $2),
		('wi_p_comment_bob', $1, 4, 'task', 'Bob Comment Ref', $2, $2),
		('wi_p_grant_carol', $1, 5, 'task', 'Carol Grant', $2, $2)`,
		tenantID, actorAlice, actorBob)
	mustExec(`INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
		VALUES('wi_p_assign_carol', $1, $2, $3)`, tenantID, actorCarol, actorAlice)
	mustExec(`INSERT INTO work_item_description_references(work_item_id, tenant_id, actor_id, ordinal)
		VALUES('wi_p_desc_carol', $1, $2, 0)`, tenantID, actorCarol)
	mustExec(`INSERT INTO work_item_comments(id, work_item_id, tenant_id, author_actor_id, body, segments)
		VALUES('wic_p_1', 'wi_p_comment_bob', $1, $2, 'ref', '[{"type":"text","content":"ref"}]'::jsonb)`, tenantID, actorAlice)
	mustExec(`INSERT INTO work_item_comment_references(comment_id, work_item_id, tenant_id, actor_id)
		VALUES('wic_p_1', 'wi_p_comment_bob', $1, $2)`, tenantID, actorBob)
	mustExec(`INSERT INTO work_item_access_grants(work_item_id, tenant_id, actor_id, granted_by_actor_id)
		VALUES('wi_p_grant_carol', $1, $2, $3)`, tenantID, actorCarol, actorAlice)

	// Personal wikis: active for Carol, soft-deleted for Bob.
	mustExec(`INSERT INTO personal_wikis(id, tenant_id, owner_actor_id, deleted_at) VALUES
		('wiki_p_carol', $1, $2, NULL),
		('wiki_p_bob_del', $1, $3, now())`, tenantID, actorCarol, actorBob)

	type seededDoc struct {
		docID string
		verID string
	}
	baseTime := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	seq := 0
	allDocs := make([]seededDoc, 0, 20)
	insertDocWithMsg := func(slug, ownerID, ownerKind string, trash, purge bool) seededDoc {
		t.Helper()
		seq++
		docID := "doc_p_" + slug
		verID := "ver_p_" + slug
		msgID := "msg_p_" + slug
		filename := slug + ".png"
		sha := fmt.Sprintf("%064x", seq)
		createdAt := baseTime.Add(time.Duration(seq) * time.Minute)
		mustExec(`INSERT INTO documents(
			id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
			creator_actor_id, creator_actor_kind, status, created_at, updated_at
		) VALUES($1, $2, $3, 'binary', $4, $5, $4, $5, 'active', $6, $6)`,
			docID, tenantID, filename, ownerID, ownerKind, createdAt)
		source := "ordinary_upload"
		if ownerKind == "agent" {
			source = "agent_publication"
		}
		mustExec(`INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id,
			image_width, image_height, created_at
		) VALUES($1, $2, $3, 1, $4, 'binary', 'image/png', 1024, $5, $6, $7, $8, 128, 128, $9)`,
			verID, tenantID, docID, filename, sha, "obj_p_"+slug, source, ownerID, createdAt)
		mustExec(`UPDATE documents SET current_version_id = $1 WHERE id = $2`, verID, docID)
		if trash || purge {
			trashedAt := createdAt.Add(time.Second)
			mustExec(`UPDATE documents SET status = 'trashed', trashed_at = $1, updated_at = $1 WHERE id = $2`, trashedAt, docID)
			if purge {
				purgedAt := trashedAt.Add(time.Second)
				mustExec(`UPDATE documents SET purged_at = $1, updated_at = $1 WHERE id = $2`, purgedAt, docID)
			}
		}

		segmentsJSON, _ := json.Marshal([]map[string]any{{
			"type":                "file",
			"content":             filename,
			"document_id":         docID,
			"document_version_id": verID,
			"filename":            filename,
			"media_type":          "image/png",
		}})
		attachmentsJSON, _ := json.Marshal([]map[string]any{{
			"id":                  "att_p_" + slug,
			"document_id":         docID,
			"document_version_id": verID,
			"filename":            filename,
			"media_type":          "image/png",
			"size_bytes":          1024,
			"sha256":              sha,
		}})
		mustExec(`INSERT INTO messages(
			id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments
		) VALUES($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
			msgID, tenantID, roomShared, actorAlice, filename, createdAt, string(segmentsJSON), string(attachmentsJSON))

		sd := seededDoc{docID: docID, verID: verID}
		allDocs = append(allDocs, sd)
		return sd
	}

	// Branch 1 & Branch 2 (human owner + agent effective owner precedence + enterprise isolation).
	_ = insertDocWithMsg("owner_alice", actorAlice, "human", false, false)
	agentAliceDoc := insertDocWithMsg("agent_alice", agentAlice, "agent", false, false)
	bobAnotherMeDoc := insertDocWithMsg("agent_bob_anotherme", agentBobAnotherMe, "agent", false, false)
	carolOverrideDoc := insertDocWithMsg("agent_override_carol", agentOverrideCar, "agent", false, false)
	_ = insertDocWithMsg("agent_revoked_alice", agentRevokedAlice, "agent", false, false)

	// Branch 3: direct collaborator active vs revoked.
	collabActive := insertDocWithMsg("collab_active_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_direct_collaborators(
		id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version, revoked_at
	) VALUES('dc_p_active', $1, $2, $3, 'viewer', 'active', $4, 1, NULL)`,
		tenantID, collabActive.docID, actorBob, actorAlice)
	collabRevoked := insertDocWithMsg("collab_revoked_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_direct_collaborators(
		id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version, revoked_at
	) VALUES('dc_p_revoked', $1, $2, $3, 'editor', 'revoked', $4, 1, now())`,
		tenantID, collabRevoked.docID, actorBob, actorAlice)

	// Branch 4: room binding active on another room, deleting room, and suspended binding.
	roomActive := insertDocWithMsg("room_bind_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role)
		VALUES('dcb_p_room_act', $1, $2, 'room', $3, 'active', 'viewer')`,
		tenantID, roomActive.docID, roomExtraBob)
	roomDeleting := insertDocWithMsg("room_bind_deleting_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role)
		VALUES('dcb_p_room_del', $1, $2, 'room', $3, 'active', 'editor')`,
		tenantID, roomDeleting.docID, roomDelBob)
	roomSuspended := insertDocWithMsg("room_bind_suspended_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role)
		VALUES('dcb_p_room_susp', $1, $2, 'room', $3, 'suspended', 'editor')`,
		tenantID, roomSuspended.docID, roomExtraBob)

	// Branch 5: all five work_item access paths.
	taskCreator := insertDocWithMsg("task_creator_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, work_item_id, status, role)
		VALUES('dcb_p_t1', $1, $2, 'task', 'wi_p_creator_bob', 'active', 'viewer')`, tenantID, taskCreator.docID)
	taskAssign := insertDocWithMsg("task_assign_carol", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, work_item_id, status, role)
		VALUES('dcb_p_t2', $1, $2, 'task', 'wi_p_assign_carol', 'active', 'viewer')`, tenantID, taskAssign.docID)
	taskDesc := insertDocWithMsg("task_desc_carol", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, work_item_id, status, role)
		VALUES('dcb_p_t3', $1, $2, 'task', 'wi_p_desc_carol', 'active', 'viewer')`, tenantID, taskDesc.docID)
	taskComment := insertDocWithMsg("task_comment_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, work_item_id, status, role)
		VALUES('dcb_p_t4', $1, $2, 'task', 'wi_p_comment_bob', 'active', 'viewer')`, tenantID, taskComment.docID)
	taskGrant := insertDocWithMsg("task_grant_carol", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, work_item_id, status, role)
		VALUES('dcb_p_t5', $1, $2, 'task', 'wi_p_grant_carol', 'active', 'viewer')`, tenantID, taskGrant.docID)

	// Branch 6: wiki_source, wiki_page, and deleted personal wiki.
	wikiSource := insertDocWithMsg("wiki_source_carol", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES('dcb_p_w1', $1, $2, 'wiki_source', 'wiki_p_carol', 'active', 'editor')`, tenantID, wikiSource.docID)
	wikiPage := insertDocWithMsg("wiki_page_carol", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES('dcb_p_w2', $1, $2, 'wiki_page', 'wiki_p_carol', 'active', 'viewer')`, tenantID, wikiPage.docID)
	wikiDeleted := insertDocWithMsg("wiki_deleted_bob", actorAlice, "human", false, false)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES('dcb_p_w3', $1, $2, 'wiki_source', 'wiki_p_bob_del', 'active', 'editor')`, tenantID, wikiDeleted.docID)

	// Lifecycle exclusions: trashed and purged documents must never surface.
	_ = insertDocWithMsg("trashed_alice", actorAlice, "human", true, false)
	_ = insertDocWithMsg("purged_alice", actorAlice, "human", true, true)

	// Oracle helper: ask PostgreSQL resolve_human_document_access_v2 directly.
	oracleDocIDs := func(accountID string) []string {
		t.Helper()
		rows, err := pool.Query(ctx, `
			SELECT d.id
			FROM documents d
			JOIN LATERAL resolve_human_document_access_v2($1, d.id) access
			  ON access.tenant_id = d.tenant_id
			 AND access.can_read
			WHERE d.tenant_id = $2
			  AND d.status = 'active'
			  AND d.purged_at IS NULL
			ORDER BY d.id ASC`, accountID, tenantID)
		if err != nil {
			t.Fatalf("oracle resolve_human_document_access_v2(%s): %v", accountID, err)
		}
		defer rows.Close()
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				t.Fatalf("scan oracle id: %v", err)
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("oracle rows err: %v", err)
		}
		return ids
	}

	// Verify enterprise isolation and NULL-owner created_by fallback expectations against the oracle itself first.
	aliceOracle := oracleDocIDs(accountAlice)
	if !slices.Contains(aliceOracle, agentAliceDoc.docID) {
		t.Fatalf("oracle missing Alice NULL-owner general-agent created_by fallback doc %s: %v", agentAliceDoc.docID, aliceOracle)
	}
	if slices.Contains(aliceOracle, bobAnotherMeDoc.docID) || slices.Contains(aliceOracle, carolOverrideDoc.docID) {
		t.Fatalf("oracle unexpectedly granted Alice enterprise-isolated agent docs: %v", aliceOracle)
	}
	bobOracle := oracleDocIDs(accountBob)
	if slices.Contains(bobOracle, agentAliceDoc.docID) || !slices.Contains(bobOracle, bobAnotherMeDoc.docID) || slices.Contains(bobOracle, carolOverrideDoc.docID) {
		t.Fatalf("oracle mismatch for Bob AnotherMe / override / isolation: %v", bobOracle)
	}
	carolOracle := oracleDocIDs(accountCarol)
	if slices.Contains(carolOracle, agentAliceDoc.docID) || !slices.Contains(carolOracle, carolOverrideDoc.docID) {
		t.Fatalf("oracle mismatch for Carol user_artifact_owner override / isolation: %v", carolOracle)
	}

	for _, tc := range []struct {
		name      string
		accountID string
		wantDocs  []string
	}{
		{name: "alice", accountID: accountAlice, wantDocs: aliceOracle},
		{name: "bob", accountID: accountBob, wantDocs: bobOracle},
		{name: "carol", accountID: accountCarol, wantDocs: carolOracle},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// 1. Default unfiltered list + rooms facet parity.
			page, err := svc.ListGallery(ctx, ListGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
				Origin:    GalleryOriginAll,
				Limit:     50,
			})
			if err != nil {
				t.Fatalf("ListGallery(%s): %v", tc.name, err)
			}
			gotDocs := make([]string, 0, len(page.Items))
			for _, it := range page.Items {
				gotDocs = append(gotDocs, it.DocumentID)
			}
			slices.Sort(gotDocs)
			if !slices.Equal(gotDocs, tc.wantDocs) {
				t.Fatalf("%s default list docs=%v want oracle=%v", tc.name, gotDocs, tc.wantDocs)
			}
			if page.TotalCount != len(tc.wantDocs) {
				t.Fatalf("%s total_count=%d want %d", tc.name, page.TotalCount, len(tc.wantDocs))
			}
			if len(page.Rooms) != 1 || page.Rooms[0].ID != roomShared || page.Rooms[0].ImageCount != len(tc.wantDocs) {
				t.Fatalf("%s rooms=%+v want 1 room (%s count=%d)", tc.name, page.Rooms, roomShared, len(tc.wantDocs))
			}

			// 2. Room-filtered list (forces separate ListLibraryGalleryRooms path) matches oracle.
			filtered, err := svc.ListGallery(ctx, ListGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
				Origin:    GalleryOriginAll,
				RoomID:    roomShared,
				Limit:     50,
			})
			if err != nil {
				t.Fatalf("ListGallery(%s, room filter): %v", tc.name, err)
			}
			if filtered.TotalCount != len(tc.wantDocs) || len(filtered.Items) != len(tc.wantDocs) {
				t.Fatalf("%s room-filtered total=%d len=%d want %d", tc.name, filtered.TotalCount, len(filtered.Items), len(tc.wantDocs))
			}
			if len(filtered.Rooms) != 1 || filtered.Rooms[0].ImageCount != len(tc.wantDocs) {
				t.Fatalf("%s room-filtered rooms=%+v want count=%d", tc.name, filtered.Rooms, len(tc.wantDocs))
			}

			// 3. Cursor pagination (Limit=3) returns rooms & total_count on every page and covers exact oracle set.
			var pagedDocs []string
			cursor := ""
			for {
				p, err := svc.ListGallery(ctx, ListGalleryInput{
					AccountID: tc.accountID,
					TenantID:  tenantID,
					Origin:    GalleryOriginAll,
					Cursor:    cursor,
					Limit:     3,
				})
				if err != nil {
					t.Fatalf("%s cursor page: %v", tc.name, err)
				}
				if p.TotalCount != len(tc.wantDocs) {
					t.Fatalf("%s cursor page total=%d want %d", tc.name, p.TotalCount, len(tc.wantDocs))
				}
				if len(p.Rooms) != 1 || p.Rooms[0].ImageCount != len(tc.wantDocs) {
					t.Fatalf("%s cursor page rooms=%+v want count=%d", tc.name, p.Rooms, len(tc.wantDocs))
				}
				for _, it := range p.Items {
					pagedDocs = append(pagedDocs, it.DocumentID)
				}
				if !p.HasMore {
					break
				}
				cursor = p.NextCursor
			}
			slices.Sort(pagedDocs)
			if !slices.Equal(pagedDocs, tc.wantDocs) {
				t.Fatalf("%s cursor-paginated docs=%v want %v", tc.name, pagedDocs, tc.wantDocs)
			}

			// 4. Past-end cursor fallback returns 0 items while preserving total_count and rooms.
			filterKey, _, err := galleryPageCursor(ListGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
			}, GalleryOriginAll, "")
			if err != nil {
				t.Fatalf("galleryPageCursor: %v", err)
			}
			pastEndCursor, err := encodeCursor(cursorState{
				Kind:          "gallery",
				PrincipalHash: principalHash(tc.accountID),
				Filter:        filterKey,
				Updated:       baseTime.Add(-24 * time.Hour),
				ID:            "ver_0",
			})
			if err != nil {
				t.Fatalf("encode past-end cursor: %v", err)
			}
			pastEnd, err := svc.ListGallery(ctx, ListGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
				Origin:    GalleryOriginAll,
				Cursor:    pastEndCursor,
				Limit:     3,
			})
			if err != nil {
				t.Fatalf("%s past-end cursor: %v", tc.name, err)
			}
			if len(pastEnd.Items) != 0 || pastEnd.HasMore || pastEnd.TotalCount != len(tc.wantDocs) || len(pastEnd.Rooms) != 1 || pastEnd.Rooms[0].ImageCount != len(tc.wantDocs) {
				t.Fatalf("%s past-end page=%+v want items=0 total=%d rooms=1", tc.name, pastEnd, len(tc.wantDocs))
			}

			// 5. Denied documents fail closed on HideGalleryItem & RestoreGalleryItem; allowed clear/restore-all matches oracle.
			wantSet := make(map[string]struct{}, len(tc.wantDocs))
			for _, id := range tc.wantDocs {
				wantSet[id] = struct{}{}
			}
			for _, sd := range allDocs {
				if _, allowed := wantSet[sd.docID]; allowed {
					continue
				}
				if err := svc.HideGalleryItem(ctx, HideGalleryItemInput{
					AccountID:         tc.accountID,
					TenantID:          tenantID,
					DocumentVersionID: sd.verID,
				}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("%s hide denied doc %s err=%v want ErrNotFound", tc.name, sd.docID, err)
				}
				if _, err := svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{
					AccountID:         tc.accountID,
					TenantID:          tenantID,
					DocumentVersionID: sd.verID,
				}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("%s restore denied doc %s err=%v want ErrNotFound", tc.name, sd.docID, err)
				}
			}

			cleared, err := svc.ClearGallery(ctx, ClearGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
				Origin:    GalleryOriginAll,
			})
			if err != nil || cleared.HiddenCount != len(tc.wantDocs) {
				t.Fatalf("%s clear=%+v err=%v want %d", tc.name, cleared, err, len(tc.wantDocs))
			}
			hiddenPage, err := svc.ListGallery(ctx, ListGalleryInput{
				AccountID:  tc.accountID,
				TenantID:   tenantID,
				Origin:     GalleryOriginAll,
				HiddenOnly: true,
				Limit:      50,
			})
			if err != nil || hiddenPage.TotalCount != len(tc.wantDocs) || hiddenPage.HiddenCount != len(tc.wantDocs) || len(hiddenPage.Items) != len(tc.wantDocs) {
				t.Fatalf("%s hidden_only page=%+v err=%v want %d", tc.name, hiddenPage, err, len(tc.wantDocs))
			}
			restored, err := svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
				AccountID: tc.accountID,
				TenantID:  tenantID,
			})
			if err != nil || restored.RestoredCount != len(tc.wantDocs) {
				t.Fatalf("%s restore-all=%+v err=%v want %d", tc.name, restored, err, len(tc.wantDocs))
			}
		})
	}
}

type capturedSQLQuery struct {
	sql  string
	args []any
}

type galleryQueryCaptureDBTX struct {
	last capturedSQLQuery
}

type noopExplainRow struct{}

func (noopExplainRow) Scan(...any) error { return pgx.ErrNoRows }

func (c *galleryQueryCaptureDBTX) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	c.last = capturedSQLQuery{sql: sql, args: args}
	return pgconn.CommandTag{}, nil
}

func (c *galleryQueryCaptureDBTX) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	c.last = capturedSQLQuery{sql: sql, args: args}
	return nil, errors.New("captured")
}

func (c *galleryQueryCaptureDBTX) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	c.last = capturedSQLQuery{sql: sql, args: args}
	return noopExplainRow{}
}

type explainPlanNode struct {
	NodeType             string            `json:"Node Type"`
	ParentRelationship   string            `json:"Parent Relationship"`
	SubplanName          string            `json:"Subplan Name"`
	RelationName         string            `json:"Relation Name"`
	CTEName              string            `json:"CTE Name"`
	ActualLoops          float64           `json:"Actual Loops"`
	ActualRows           float64           `json:"Actual Rows"`
	RowsRemovedByFilter  float64           `json:"Rows Removed by Filter"`
	RowsRemovedByJoin    float64           `json:"Rows Removed by Join Filter"`
	RowsRemovedByRecheck float64           `json:"Rows Removed by Index Recheck"`
	Plans                []explainPlanNode `json:"Plans"`
}

func (n explainPlanNode) rowVisits() float64 {
	return (n.ActualRows + n.RowsRemovedByFilter + n.RowsRemovedByJoin + n.RowsRemovedByRecheck) * n.ActualLoops
}

func (n explainPlanNode) totalRowVisits() float64 {
	total := n.rowVisits()
	for _, child := range n.Plans {
		total += child.totalRowVisits()
	}
	return total
}

type explainJSONDoc struct {
	Plan          explainPlanNode `json:"Plan"`
	ExecutionTime float64         `json:"Execution Time"`
}

func walkExplainNodes(node explainPlanNode, fn func(explainPlanNode)) {
	fn(node)
	for _, child := range node.Plans {
		walkExplainNodes(child, fn)
	}
}

func TestLibraryGalleryPostgresExplainPlansNoQuadraticDocumentScan(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()
	svc := New(pool)

	const (
		tenantID     = "tenant_gal_plan"
		accountAlice = "acc_gal_plan_alice"
		actorAlice   = "act_gal_plan_alice"
		accountBob   = "acc_gal_plan_bob"
		actorBob     = "act_gal_plan_bob"
		agentID      = "ag_gal_plan_artist"
		numRooms     = 10
		numImages    = 400
		numPlainMsgs = 600
		numHidden    = 50
	)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES
		($1, 'alice-plan@example.test', 'h1'),
		($2, 'bob-plan@example.test', 'h2')`, accountAlice, accountBob)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $3, 'human', 'Alice Plan', $4, NULL),
		($2, $3, 'human', 'Bob Plan', $5, NULL),
		($6, $3, 'agent', 'Artist Plan', NULL, 'artist_plan')`,
		actorAlice, actorBob, tenantID, accountAlice, accountBob, agentID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
	) VALUES($1, $2, 'agm_plan_artist', 'active', 'Generate', 'local/mflux', $3, 'comp1', 'codex', 'grant1')`,
		agentID, tenantID, actorAlice)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		SELECT 'room_plan_' || lpad(g::text, 3, '0'), $1, 'Plan Room ' || lpad(g::text, 3, '0'), $2
		FROM generate_series(1, $3::int) AS g`, tenantID, actorAlice, numRooms)

	// Alice and Artist in all 10 rooms; Bob in first 5 rooms (200 room-bound unchecked docs).
	mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
		SELECT 'room_plan_' || lpad(g::text, 3, '0'), $1, a.actor_id, 'member', $2, 'ep_plan_' || g || '_' || a.actor_id
		FROM generate_series(1, $3::int) AS g
		CROSS JOIN (VALUES ($2), ($4)) AS a(actor_id)
		UNION ALL
		SELECT 'room_plan_' || lpad(g::text, 3, '0'), $1, $5, 'member', $2, 'ep_plan_' || g || '_' || $5
		FROM generate_series(1, $3::int / 2) AS g`,
		tenantID, actorAlice, numRooms, agentID, actorBob)

	mustExec(`INSERT INTO documents(
		id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
		creator_actor_id, creator_actor_kind, status, created_at, updated_at
	)
	SELECT
		'doc_plan_' || lpad(g::text, 4, '0'),
		$1,
		'plan-' || lpad(g::text, 4, '0') || '.png',
		'binary',
		CASE WHEN g % 2 = 0 THEN $2 ELSE $3 END,
		CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'human' END,
		CASE WHEN g % 2 = 0 THEN $2 ELSE $3 END,
		CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'human' END,
		'active',
		timestamptz '2026-12-01 00:00:00+00' + (g || ' minutes')::interval,
		timestamptz '2026-12-01 00:00:00+00' + (g || ' minutes')::interval
	FROM generate_series(1, $4::int) AS g`, tenantID, agentID, actorAlice, numImages)

	mustExec(`INSERT INTO document_versions(
		id, tenant_id, document_id, version_number, filename, representation_format,
		media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id,
		image_width, image_height, created_at
	)
	SELECT
		'ver_plan_' || lpad(g::text, 4, '0'),
		$1,
		'doc_plan_' || lpad(g::text, 4, '0'),
		1,
		'plan-' || lpad(g::text, 4, '0') || '.png',
		'binary',
		'image/png',
		4096,
		md5('plan_a_' || g::text) || md5('plan_b_' || g::text),
		'obj_plan_' || lpad(g::text, 4, '0'),
		CASE WHEN g % 2 = 0 THEN 'agent_publication' ELSE 'ordinary_upload' END,
		CASE WHEN g % 2 = 0 THEN $2 ELSE $3 END,
		512,
		512,
		timestamptz '2026-12-01 00:00:00+00' + (g || ' minutes')::interval
	FROM generate_series(1, $4::int) AS g`, tenantID, agentID, actorAlice, numImages)

	mustExec(`UPDATE documents d SET current_version_id = 'ver_plan_' || substr(d.id, 10) WHERE d.tenant_id = $1`, tenantID)

	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role)
		SELECT
			'bind_plan_' || lpad(g::text, 4, '0'),
			$1,
			'doc_plan_' || lpad(g::text, 4, '0'),
			'room',
			'room_plan_' || lpad((((g - 1) % $2::int) + 1)::text, 3, '0'),
			'active',
			'editor'
		FROM generate_series(1, $3::int) AS g`, tenantID, numRooms, numImages)

	mustExec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments)
		SELECT
			'msg_plan_img_' || lpad(g::text, 4, '0'),
			$1,
			'room_plan_' || lpad((((g - 1) % $2::int) + 1)::text, 3, '0'),
			CASE WHEN g % 2 = 0 THEN $3 ELSE $4 END,
			'plan-' || lpad(g::text, 4, '0') || '.png',
			timestamptz '2026-12-01 00:00:00+00' + (g || ' minutes')::interval,
			jsonb_build_array(jsonb_build_object(
				'type', 'file',
				'content', 'plan-' || lpad(g::text, 4, '0') || '.png',
				'document_id', 'doc_plan_' || lpad(g::text, 4, '0'),
				'document_version_id', 'ver_plan_' || lpad(g::text, 4, '0'),
				'filename', 'plan-' || lpad(g::text, 4, '0') || '.png',
				'media_type', 'image/png'
			)),
			jsonb_build_array(jsonb_build_object(
				'id', 'att_plan_' || lpad(g::text, 4, '0'),
				'document_id', 'doc_plan_' || lpad(g::text, 4, '0'),
				'document_version_id', 'ver_plan_' || lpad(g::text, 4, '0'),
				'filename', 'plan-' || lpad(g::text, 4, '0') || '.png',
				'media_type', 'image/png',
				'size_bytes', 4096,
				'sha256', md5('plan_a_' || g::text) || md5('plan_b_' || g::text)
			))
		FROM generate_series(1, $5::int) AS g`, tenantID, numRooms, agentID, actorAlice, numImages)

	mustExec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments)
		SELECT
			'msg_plan_txt_' || lpad(g::text, 5, '0'),
			$1,
			'room_plan_' || lpad((((g - 1) % $2::int) + 1)::text, 3, '0'),
			$3,
			'Plain message #' || g::text,
			timestamptz '2026-12-01 00:00:00+00' + (g || ' seconds')::interval,
			jsonb_build_array(jsonb_build_object('type', 'text', 'content', 'Plain message #' || g::text)),
			'[]'::jsonb
		FROM generate_series(1, $4::int) AS g`, tenantID, numRooms, actorAlice, numPlainMsgs)

	mustExec(`INSERT INTO gallery_hidden_items(account_id, tenant_id, document_version_id)
		SELECT $1, $2, 'ver_plan_' || lpad(g::text, 4, '0')
		FROM generate_series(1, $3::int) AS g`, accountAlice, tenantID, numHidden)

	mustExec(`ANALYZE`)

	// Confirm Service.ListGallery results before asserting query plans.
	alicePage, err := svc.ListGallery(ctx, ListGalleryInput{
		AccountID: accountAlice, TenantID: tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil {
		t.Fatalf("alice ListGallery: %v", err)
	}
	if alicePage.TotalCount != numImages-numHidden || alicePage.HiddenCount != numHidden || len(alicePage.Items) != 30 || len(alicePage.Rooms) != numRooms {
		t.Fatalf("alice page mismatch: total=%d hidden=%d items=%d rooms=%d",
			alicePage.TotalCount, alicePage.HiddenCount, len(alicePage.Items), len(alicePage.Rooms))
	}
	bobPage, err := svc.ListGallery(ctx, ListGalleryInput{
		AccountID: accountBob, TenantID: tenantID, Origin: GalleryOriginAll, Limit: 30,
	})
	if err != nil {
		t.Fatalf("bob ListGallery: %v", err)
	}
	if bobPage.TotalCount != numImages/2 || bobPage.HiddenCount != 0 || len(bobPage.Items) != 30 || len(bobPage.Rooms) != numRooms/2 {
		t.Fatalf("bob page mismatch: total=%d hidden=%d items=%d rooms=%d",
			bobPage.TotalCount, bobPage.HiddenCount, len(bobPage.Items), len(bobPage.Rooms))
	}

	type planCheck struct {
		name  string
		query capturedSQLQuery
	}
	capture := func(fn func(*store.Queries)) capturedSQLQuery {
		c := &galleryQueryCaptureDBTX{}
		fn(store.New(c))
		if c.last.sql == "" {
			t.Fatal("failed to capture sqlc query")
		}
		return c.last
	}

	checks := []planCheck{
		{
			name: "ListLibraryGalleryImages/alice",
			query: capture(func(q *store.Queries) {
				_, _ = q.ListLibraryGalleryImages(ctx, store.ListLibraryGalleryImagesParams{
					IncludeRooms: true, AccountID: accountAlice, TenantID: tenantID, ActorID: actorAlice,
					OriginFilter: "all", PageLimit: 31, CursorCreatedAt: pgtype.Timestamptz{Valid: false},
				})
			}),
		},
		{
			name: "ListLibraryGalleryImages/bob_unchecked_room_bindings",
			query: capture(func(q *store.Queries) {
				_, _ = q.ListLibraryGalleryImages(ctx, store.ListLibraryGalleryImagesParams{
					IncludeRooms: true, AccountID: accountBob, TenantID: tenantID, ActorID: actorBob,
					OriginFilter: "all", PageLimit: 31, CursorCreatedAt: pgtype.Timestamptz{Valid: false},
				})
			}),
		},
		{
			name: "CountLibraryGalleryImages/bob",
			query: capture(func(q *store.Queries) {
				_, _ = q.CountLibraryGalleryImages(ctx, store.CountLibraryGalleryImagesParams{
					AccountID: accountBob, TenantID: tenantID, ActorID: actorBob, OriginFilter: "all",
				})
			}),
		},
		{
			name: "ListLibraryGalleryRooms/bob",
			query: capture(func(q *store.Queries) {
				_, _ = q.ListLibraryGalleryRooms(ctx, store.ListLibraryGalleryRoomsParams{
					AccountID: accountBob, TenantID: tenantID, ActorID: actorBob, OriginFilter: "all",
				})
			}),
		},
		{
			name: "CountLibraryGalleryHiddenImages/alice",
			query: capture(func(q *store.Queries) {
				_, _ = q.CountLibraryGalleryHiddenImages(ctx, store.CountLibraryGalleryHiddenImagesParams{
					AccountID: accountAlice, TenantID: tenantID, ActorID: actorAlice,
				})
			}),
		},
		{
			name: "ClearLibraryGalleryItems/bob",
			query: capture(func(q *store.Queries) {
				_, _ = q.ClearLibraryGalleryItems(ctx, store.ClearLibraryGalleryItemsParams{
					AccountID: accountBob, TenantID: tenantID, ActorID: actorBob, OriginFilter: "all",
				})
			}),
		},
		{
			name: "RestoreAllLibraryGalleryItems/alice",
			query: capture(func(q *store.Queries) {
				_, _ = q.RestoreAllLibraryGalleryItems(ctx, store.RestoreAllLibraryGalleryItemsParams{
					AccountID: accountAlice, TenantID: tenantID, ActorID: actorAlice,
				})
			}),
		},
		{
			name: "ListClearableLibraryGalleryVersionIDs/bob",
			query: capture(func(q *store.Queries) {
				_, _ = q.ListClearableLibraryGalleryVersionIDs(ctx, store.ListClearableLibraryGalleryVersionIDsParams{
					AccountID: accountBob, TenantID: tenantID, ActorID: actorBob, OriginFilter: "all",
				})
			}),
		},
		{
			name: "ListRestorableLibraryGalleryVersionIDs/alice",
			query: capture(func(q *store.Queries) {
				_, _ = q.ListRestorableLibraryGalleryVersionIDs(ctx, store.ListRestorableLibraryGalleryVersionIDsParams{
					AccountID: accountAlice, TenantID: tenantID, ActorID: actorAlice,
				})
			}),
		},
	}

	guardedRelations := map[string]bool{
		"documents":                     true,
		"document_versions":             true,
		"messages":                      true,
		"document_context_bindings":     true,
		"document_direct_collaborators": true,
	}

	const (
		// On 400 images + 600 plain messages (1,000 messages total) and 50 hidden items:
		// a linear O(N+M) plan visits <= 1,000 rows per node and ~3k-13k total rows
		// across the whole tree, whereas any quadratic rescan (documents x documents = 160k,
		// unchecked x bindings = 80k, hidden x messages = 50k) blows past these bounds.
		maxSingleNodeRowVisits = 3000.0
		maxTreeRowVisits       = 20000.0
	)

	for _, cacheMode := range []string{"auto", "force_generic_plan"} {
		for idx, tc := range checks {
			t.Run(cacheMode+"/"+tc.name, func(t *testing.T) {
				conn, err := pool.Acquire(ctx)
				if err != nil {
					t.Fatalf("acquire explain conn: %v", err)
				}
				defer conn.Release()

				stmtName := fmt.Sprintf("gallery_plan_%s_%d", cacheMode, idx)
				defer func() {
					_ = conn.Conn().Deallocate(ctx, stmtName)
				}()

				tx, err := conn.Begin(ctx)
				if err != nil {
					t.Fatalf("begin explain tx: %v", err)
				}
				defer func() { _ = tx.Rollback(ctx) }()

				if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+cacheMode); err != nil {
					t.Fatalf("set plan_cache_mode=%s: %v", cacheMode, err)
				}
				if _, err := tx.Prepare(ctx, stmtName, tc.query.sql); err != nil {
					t.Fatalf("prepare %s (%s): %v", tc.name, cacheMode, err)
				}
				placeholders := make([]string, len(tc.query.args))
				for i := range placeholders {
					placeholders[i] = fmt.Sprintf("$%d", i+1)
				}
				// EXPLAIN with bind arguments plans its utility statement as a custom query.
				// EXECUTE over a prepared statement exercises PostgreSQL's real cached/generic
				// plan path under the selected plan_cache_mode.
				explainSQL := "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE " + stmtName + "(" + strings.Join(placeholders, ",") + ")"
				explainArgs := append([]any{pgx.QueryExecModeSimpleProtocol}, tc.query.args...)
				var rawPlan []byte
				if err := tx.QueryRow(ctx, explainSQL, explainArgs...).Scan(&rawPlan); err != nil {
					t.Fatalf("EXPLAIN EXECUTE %s (%s): %v", tc.name, cacheMode, err)
				}
				var docs []explainJSONDoc
				if err := json.Unmarshal(rawPlan, &docs); err != nil || len(docs) != 1 {
					t.Fatalf("decode EXPLAIN JSON %s: err=%v len=%d", tc.name, err, len(docs))
				}
				if cacheMode == "force_generic_plan" && strings.Contains(string(rawPlan), tenantID) {
					t.Fatalf("expected parameter-blind generic plan without folded tenant_id %q in %s (%s)\nplan=%s",
						tenantID, tc.name, cacheMode, string(rawPlan))
				}
				if cacheMode == "auto" && !strings.Contains(string(rawPlan), tenantID) {
					t.Fatalf("expected custom plan with bound tenant_id %q in %s (%s)\nplan=%s",
						tenantID, tc.name, cacheMode, string(rawPlan))
				}
				treeVisits := docs[0].Plan.totalRowVisits()
				var maxNodeVisits float64
				var maxNodeDesc string
				walkExplainNodes(docs[0].Plan, func(n explainPlanNode) {
					if n.NodeType == "Seq Scan" && guardedRelations[n.RelationName] && n.ActualLoops > 1 {
						t.Errorf("quadratic Seq Scan on %s in %s (%s): actual_loops=%.0f (want <= 1)\nplan=%s",
							n.RelationName, tc.name, cacheMode, n.ActualLoops, string(rawPlan))
					}
					visits := n.rowVisits()
					if visits > maxNodeVisits {
						maxNodeVisits = visits
						target := n.RelationName
						if target == "" {
							target = n.CTEName
						}
						if target == "" {
							target = n.SubplanName
						}
						maxNodeDesc = fmt.Sprintf("%s(%s) loops=%.0f rows=%.0f filt=%.0f join_filt=%.0f recheck=%.0f",
							n.NodeType, target, n.ActualLoops, n.ActualRows, n.RowsRemovedByFilter, n.RowsRemovedByJoin, n.RowsRemovedByRecheck)
					}
					if visits > maxSingleNodeRowVisits {
						t.Errorf("excessive per-node row visits in %s (%s): node=%s rel=%q cte=%q subplan=%q visits=%.0f (max %.0f, loops=%.0f rows=%.0f filt=%.0f join_filt=%.0f recheck=%.0f)\nplan=%s",
							tc.name, cacheMode, n.NodeType, n.RelationName, n.CTEName, n.SubplanName,
							visits, maxSingleNodeRowVisits, n.ActualLoops, n.ActualRows, n.RowsRemovedByFilter, n.RowsRemovedByJoin, n.RowsRemovedByRecheck, string(rawPlan))
					}
				})
				t.Logf("%s (%s): execution_ms=%.3f tree_row_visits=%.0f max_node_visits=%.0f [%s]",
					tc.name, cacheMode, docs[0].ExecutionTime, treeVisits, maxNodeVisits, maxNodeDesc)
				if treeVisits > maxTreeRowVisits {
					t.Errorf("excessive total tree row visits in %s (%s): %.0f exceeds %.0f\nplan=%s",
						tc.name, cacheMode, treeVisits, maxTreeRowVisits, string(rawPlan))
				}
			})
		}
	}
}

func TestLibraryGalleryAgentParityPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	pngBytes := encodeTestPNG(t, 200, 150)

	vOldA := env.putAndPostImage("msg_ag_old_a", env.roomPub, true, "old-a.png", "image/png", pngBytes, baseTime, 1)
	vOldB := env.putAndPostImage("msg_ag_old_b", env.roomPub, true, "old-b.png", "image/png", pngBytes, baseTime.Add(1*time.Minute), 2)
	vNewest := env.putAndPostImage("msg_ag_newest", env.roomPub, true, "newest.png", "image/png", pngBytes, baseTime.Add(5*time.Minute), 3)
	vTrashed := env.putAndPostImage("msg_ag_trashed", env.roomPrivA, false, "trashed.png", "image/png", pngBytes, baseTime.Add(2*time.Minute), 4)
	pdfDoc := env.putAndPostImage("msg_ag_pdf", env.roomPub, false, "spec.pdf", "application/pdf", []byte("%PDF-1.4\n"), baseTime.Add(3*time.Minute), 5)

	// P2-2 & P2-3: Accessible PDF conversation attachment fails closed with ErrNotFound
	// across InspectGalleryItem, HideAgentGalleryItem, HideGalleryItem, and RestoreAgentGalleryItem
	// without inserting any tombstone into gallery_hidden_items.
	if _, err := env.svc.InspectGalleryItem(ctx, env.accountA, env.tenantID, pdfDoc.DocumentVersionID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("InspectGalleryItem(pdf) err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: pdfDoc.DocumentVersionID, OperationID: "op_pdf_hide",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("HideAgentGalleryItem(pdf) err=%v want ErrNotFound", err)
	}
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: pdfDoc.DocumentVersionID,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("HideGalleryItem(pdf) err=%v want ErrNotFound", err)
	}
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: pdfDoc.DocumentVersionID, OperationID: "op_pdf_restore",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RestoreAgentGalleryItem(pdf) err=%v want ErrNotFound", err)
	}
	var pdfTombstone bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM gallery_hidden_items WHERE document_version_id = $1)`, pdfDoc.DocumentVersionID).Scan(&pdfTombstone); err != nil || pdfTombstone {
		t.Fatalf("PDF must never receive hidden tombstone: exists=%v err=%v", pdfTombstone, err)
	}

	// P1-1: Full-set state version detects older-item swap even when count and newest item stay identical.
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldB.DocumentVersionID,
	}); err != nil {
		t.Fatalf("hide vOldB: %v", err)
	}
	clearPlanBefore, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || clearPlanBefore.VisibleCount != 2 {
		t.Fatalf("PlanClearGallery before swap=%+v err=%v", clearPlanBefore, err)
	}
	raPlanBefore, err := env.svc.PlanRestoreAllGallery(ctx, env.accountA, env.tenantID)
	if err != nil || raPlanBefore.HiddenCount != 1 {
		t.Fatalf("PlanRestoreAllGallery before swap=%+v err=%v", raPlanBefore, err)
	}
	// Swap older visible (vOldA) with older hidden (vOldB).
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID,
	}); err != nil {
		t.Fatalf("hide vOldA: %v", err)
	}
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldB.DocumentVersionID,
	}); err != nil {
		t.Fatalf("restore vOldB: %v", err)
	}
	clearPlanAfter, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || clearPlanAfter.VisibleCount != 2 {
		t.Fatalf("PlanClearGallery after swap=%+v err=%v", clearPlanAfter, err)
	}
	if clearPlanAfter.StateVersion == clearPlanBefore.StateVersion {
		t.Fatalf("clear state version failed to change after older-item swap: %s", clearPlanBefore.StateVersion)
	}
	raPlanAfter, err := env.svc.PlanRestoreAllGallery(ctx, env.accountA, env.tenantID)
	if err != nil || raPlanAfter.HiddenCount != 1 {
		t.Fatalf("PlanRestoreAllGallery after swap=%+v err=%v", raPlanAfter, err)
	}
	if raPlanAfter.StateVersion == raPlanBefore.StateVersion {
		t.Fatalf("restore-all state version failed to change after older-item swap: %s", raPlanBefore.StateVersion)
	}
	// Applying stale pre-swap version MUST fail closed with ErrVersionConflict.
	if _, err := env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated, ExpectedStateVersion: clearPlanBefore.StateVersion,
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale ClearAgentGallery err=%v want ErrVersionConflict", err)
	}
	if _, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, ExpectedStateVersion: raPlanBefore.StateVersion,
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale RestoreAllAgentGallery err=%v want ErrVersionConflict", err)
	}

	// P1-2: Tier B no-op plan drift fails closed on concurrent state change;
	// Tier C ClearAgentGallery hides strictly approved IDs and rejects newly arrived image.
	noopState, err := env.svc.InspectGalleryItem(ctx, env.accountA, env.tenantID, vOldA.DocumentVersionID)
	if err != nil || !noopState.Hidden {
		t.Fatalf("InspectGalleryItem(vOldA)=%+v err=%v want hidden=true", noopState, err)
	}
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID,
	}); err != nil {
		t.Fatalf("restore vOldA concurrently: %v", err)
	}
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID, ExpectedStateVersion: noopState.StateVersion,
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale no-op hide err=%v want ErrVersionConflict", err)
	}

	approvedPlan, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || approvedPlan.VisibleCount != 3 {
		t.Fatalf("approved clear plan=%+v err=%v want 3", approvedPlan, err)
	}
	// New image arrives before ClearAgentGallery executes -> MUST fail with ErrVersionConflict and hide 0 rows!
	vArrived := env.putAndPostImage("msg_ag_arrived", env.roomPub, true, "arrived.png", "image/png", pngBytes, baseTime.Add(10*time.Minute), 6)
	if _, err := env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated, ExpectedStateVersion: approvedPlan.StateVersion,
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("ClearAgentGallery after new arrival err=%v want ErrVersionConflict", err)
	}
	// Re-plan with all 4 visible generated images and execute ClearAgentGallery atomically.
	freshPlan, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || freshPlan.VisibleCount != 4 {
		t.Fatalf("fresh clear plan=%+v err=%v want 4", freshPlan, err)
	}
	cleared, err := env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated, ExpectedStateVersion: freshPlan.StateVersion,
	})
	if err != nil || cleared.HiddenCount != 4 {
		t.Fatalf("ClearAgentGallery=%+v err=%v want 4", cleared, err)
	}

	// P1-3: Transactional Tier B operation_id idempotency against real command_replays table.
	r1, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID, OperationID: "op_pg_restore_1",
	})
	if err != nil || !r1.Restored {
		t.Fatalf("first RestoreAgentGalleryItem=%+v err=%v want restored=true", r1, err)
	}
	// Retrying with identical operation_id MUST replay restored=true instead of flipping to false.
	r2, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID, OperationID: "op_pg_restore_1",
	})
	if err != nil || !r2.Restored {
		t.Fatalf("replayed RestoreAgentGalleryItem=%+v err=%v want restored=true", r2, err)
	}
	// Reusing op_pg_restore_1 with a different target OR different action MUST fail with ErrIdempotencyConflict.
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldB.DocumentVersionID, OperationID: "op_pg_restore_1",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("different target reuse err=%v want ErrIdempotencyConflict", err)
	}
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vOldA.DocumentVersionID, OperationID: "op_pg_restore_1",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("cross-action reuse err=%v want ErrIdempotencyConflict", err)
	}

	// P2-4: Hide vTrashed, then trash its document. RestoreAllAgentGallery must restore ONLY
	// the 3 remaining accessible hidden items (vOldB, vNewest, vArrived) and preserve vTrashed's tombstone!
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vTrashed.DocumentVersionID,
	}); err != nil {
		t.Fatalf("hide vTrashed before trash: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE documents SET status = 'trashed' WHERE id = $1`, vTrashed.DocumentID); err != nil {
		t.Fatalf("trash document: %v", err)
	}

	ra1, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, OperationID: "op_pg_ra_1",
	})
	if err != nil || ra1.RestoredCount != 3 {
		t.Fatalf("RestoreAllAgentGallery=%+v err=%v want 3", ra1, err)
	}
	var trashedStillHidden bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM gallery_hidden_items WHERE account_id=$1 AND tenant_id=$2 AND document_version_id=$3)`,
		env.accountA, env.tenantID, vTrashed.DocumentVersionID).Scan(&trashedStillHidden); err != nil || !trashedStillHidden {
		t.Fatalf("trashed hidden marker was unexpectedly cleared by restore-all: exists=%v err=%v", trashedStillHidden, err)
	}
	// Hide vNewest again, then retry op_pg_ra_1: must replay RestoredCount=3 and leave vNewest hidden!
	if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vNewest.DocumentVersionID,
	}); err != nil {
		t.Fatalf("re-hide vNewest: %v", err)
	}
	ra2, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, OperationID: "op_pg_ra_1",
	})
	if err != nil || ra2.RestoredCount != 3 {
		t.Fatalf("replayed RestoreAllAgentGallery=%+v err=%v want 3", ra2, err)
	}
	newestState, err := env.svc.InspectGalleryItem(ctx, env.accountA, env.tenantID, vNewest.DocumentVersionID)
	if err != nil || !newestState.Hidden {
		t.Fatalf("replayed restore-all restored newly hidden item: state=%+v err=%v", newestState, err)
	}
	// Restore vNewest cleanly, then run restore-all with 0 accessible hidden items and confirm vTrashed tombstone survives!
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: vNewest.DocumentVersionID,
	}); err != nil {
		t.Fatalf("restore vNewest: %v", err)
	}
	raEmpty, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, OperationID: "op_pg_ra_empty",
	})
	if err != nil || raEmpty.RestoredCount != 0 {
		t.Fatalf("empty RestoreAllAgentGallery=%+v err=%v want 0", raEmpty, err)
	}
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM gallery_hidden_items WHERE account_id=$1 AND tenant_id=$2 AND document_version_id=$3)`,
		env.accountA, env.tenantID, vTrashed.DocumentVersionID).Scan(&trashedStillHidden); err != nil || !trashedStillHidden {
		t.Fatalf("empty restore-all cleared trashed hidden marker: exists=%v err=%v", trashedStillHidden, err)
	}
	_ = vArrived

	// P2-5: 200-character CJK query pagination round-trip with cursor <= 1024 bytes.
	cjkQuery := strings.Repeat("\u56fe", MaxGalleryQueryRunes)
	cjk1 := env.putAndPostImage("msg_ag_cjk_1", env.roomPub, true, "cjk-1.png", "image/png", pngBytes, baseTime.Add(20*time.Minute), 20)
	cjk2 := env.putAndPostImage("msg_ag_cjk_2", env.roomPub, true, "cjk-2.png", "image/png", pngBytes, baseTime.Add(21*time.Minute), 21)
	if _, err := pool.Exec(ctx, `UPDATE documents SET title = $1 WHERE id IN ($2, $3)`, cjkQuery, cjk1.DocumentID, cjk2.DocumentID); err != nil {
		t.Fatalf("update titles to 200-char CJK query: %v", err)
	}

	cjkPage1, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Query: cjkQuery, Limit: 1,
	})
	if err != nil || !cjkPage1.HasMore || len(cjkPage1.Items) != 1 || cjkPage1.TotalCount != 2 {
		t.Fatalf("200-char CJK page 1=%+v err=%v", cjkPage1, err)
	}
	if len(cjkPage1.NextCursor) == 0 || len(cjkPage1.NextCursor) > 1024 {
		t.Fatalf("200-char CJK NextCursor length=%d exceeds 1024 bytes", len(cjkPage1.NextCursor))
	}
	cjkPage2, err := env.svc.ListGallery(ctx, ListGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginAll, Query: cjkQuery, Cursor: cjkPage1.NextCursor, Limit: 1,
	})
	if err != nil || cjkPage2.HasMore || len(cjkPage2.Items) != 1 || cjkPage2.TotalCount != 2 {
		t.Fatalf("200-char CJK page 2=%+v err=%v", cjkPage2, err)
	}
	gotIDs := []string{cjkPage1.Items[0].DocumentVersionID, cjkPage2.Items[0].DocumentVersionID}
	slices.Sort(gotIDs)
	wantIDs := []string{cjk1.DocumentVersionID, cjk2.DocumentVersionID}
	slices.Sort(wantIDs)
	if !slices.Equal(gotIDs, wantIDs) {
		t.Fatalf("200-char CJK pagination IDs=%v want %v", gotIDs, wantIDs)
	}
}

func TestLibraryGalleryConcurrencyLocksAndDMLDriftPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	baseTime := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	pngBytes := encodeTestPNG(t, 160, 120)
	v1 := env.putAndPostImage("msg_lock_1", env.roomPub, true, "lock-1.png", "image/png", pngBytes, baseTime, 1)
	v2 := env.putAndPostImage("msg_lock_2", env.roomPub, true, "lock-2.png", "image/png", pngBytes, baseTime.Add(time.Minute), 2)

	// 1. UI writers acquire the same gallery-mutation|<tenant>|<account> advisory lock
	// as agent writers, so a concurrent UI HideGalleryItem blocks until ClearAgentGallery commits.
	plan, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || plan.VisibleCount != 2 {
		t.Fatalf("PlanClearGallery=%+v err=%v want 2", plan, err)
	}

	hookEntered := make(chan struct{})
	releaseClear := make(chan struct{})
	env.svc.testHooks.beforeGalleryAgentDML = func(_ context.Context, action string) {
		if action == "clear" {
			close(hookEntered)
			<-releaseClear
		}
	}

	clearDone := make(chan error, 1)
	go func() {
		res, err := env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
			AccountID:            env.accountA,
			TenantID:             env.tenantID,
			Origin:               GalleryOriginGenerated,
			ExpectedStateVersion: plan.StateVersion,
		})
		if err == nil && res.HiddenCount != 2 {
			err = fmt.Errorf("expected HiddenCount=2, got %d", res.HiddenCount)
		}
		clearDone <- err
	}()

	<-hookEntered

	uiDone := make(chan error, 1)
	go func() {
		uiDone <- env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
			AccountID:         env.accountA,
			TenantID:          env.tenantID,
			DocumentVersionID: v1.DocumentVersionID,
		})
	}()

	select {
	case err := <-uiDone:
		t.Fatalf("UI HideGalleryItem completed while agent clear held advisory lock (err=%v)", err)
	case <-time.After(150 * time.Millisecond):
	}

	close(releaseClear)
	if err := <-clearDone; err != nil {
		t.Fatalf("ClearAgentGallery failed: %v", err)
	}
	if err := <-uiDone; err != nil {
		t.Fatalf("UI HideGalleryItem after unlock failed: %v", err)
	}
	env.svc.testHooks.beforeGalleryAgentDML = nil

	// 2. DML affected-count drift guard on RestoreAllAgentGallery:
	// if one of the 2 planned hidden rows disappears out-of-band before DML runs,
	// RestoreAllAgentGallery rolls back with ErrVersionConflict, leaves the second
	// row hidden, and saves ZERO replay record in command_replays.
	env.svc.testHooks.beforeGalleryAgentDML = func(hctx context.Context, action string) {
		if action == "restore_all" {
			if _, err := pool.Exec(hctx, `DELETE FROM gallery_hidden_items WHERE account_id=$1 AND tenant_id=$2 AND document_version_id=$3`,
				env.accountA, env.tenantID, v1.DocumentVersionID); err != nil {
				t.Errorf("out-of-band delete: %v", err)
			}
		}
	}
	_, err = env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID:   env.accountA,
		TenantID:    env.tenantID,
		OperationID: "op_pg_drift_ra_1",
	})
	env.svc.testHooks.beforeGalleryAgentDML = nil
	if !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("RestoreAllAgentGallery affected-count drift err=%v want ErrVersionConflict", err)
	}
	// v2 must STILL be hidden (rolled back) and op_pg_drift_ra_1 must NOT be saved in command_replays!
	var v2StillHidden, replaySaved bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM gallery_hidden_items WHERE account_id=$1 AND tenant_id=$2 AND document_version_id=$3)`,
		env.accountA, env.tenantID, v2.DocumentVersionID).Scan(&v2StillHidden); err != nil || !v2StillHidden {
		t.Fatalf("v2 should remain hidden after rollback: exists=%v err=%v", v2StillHidden, err)
	}
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM command_replays WHERE scope=$1 AND operation=$2 AND key=$3)`,
		"account:"+env.accountA, GalleryAgentIdempotencyOperation(env.tenantID), "op_pg_drift_ra_1").Scan(&replaySaved); err != nil || replaySaved {
		t.Fatalf("rolled-back restore-all must not persist replay: saved=%v err=%v", replaySaved, err)
	}

	// 3. DML affected-count drift guard on ClearAgentGallery:
	// restore v2 first so both v1 and v2 are visible, then inject an out-of-band hide
	// on v1 before ClearAgentGallery DML runs -> rolls back with ErrVersionConflict and leaves v2 visible.
	if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: v2.DocumentVersionID,
	}); err != nil {
		t.Fatalf("restore v2: %v", err)
	}
	clearPlan2, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{
		AccountID: env.accountA, TenantID: env.tenantID, Origin: GalleryOriginGenerated,
	})
	if err != nil || clearPlan2.VisibleCount != 2 {
		t.Fatalf("clearPlan2=%+v err=%v want 2", clearPlan2, err)
	}
	env.svc.testHooks.beforeGalleryAgentDML = func(hctx context.Context, action string) {
		if action == "clear" {
			if _, err := pool.Exec(hctx, `INSERT INTO gallery_hidden_items(account_id, tenant_id, document_version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				env.accountA, env.tenantID, v1.DocumentVersionID); err != nil {
				t.Errorf("out-of-band insert: %v", err)
			}
		}
	}
	_, err = env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
		AccountID:            env.accountA,
		TenantID:             env.tenantID,
		Origin:               GalleryOriginGenerated,
		ExpectedStateVersion: clearPlan2.StateVersion,
	})
	env.svc.testHooks.beforeGalleryAgentDML = nil
	if !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("ClearAgentGallery affected-count drift err=%v want ErrVersionConflict", err)
	}
	var v2HiddenAfterRollback bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM gallery_hidden_items WHERE account_id=$1 AND tenant_id=$2 AND document_version_id=$3)`,
		env.accountA, env.tenantID, v2.DocumentVersionID).Scan(&v2HiddenAfterRollback); err != nil || v2HiddenAfterRollback {
		t.Fatalf("v2 should remain visible after ClearAgentGallery rollback: hidden=%v err=%v", v2HiddenAfterRollback, err)
	}
}

func TestLibraryGalleryWebRestoreAllPreservesTrashedAndInaccessibleTombstonesPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	listTombstones := func(accountID, tenantID string) []string {
		t.Helper()
		rows, err := pool.Query(ctx, `
			SELECT document_version_id
			FROM gallery_hidden_items
			WHERE account_id = $1 AND tenant_id = $2
			ORDER BY document_version_id ASC`, accountID, tenantID)
		if err != nil {
			t.Fatalf("query tombstones(%s, %s): %v", accountID, tenantID, err)
		}
		defer rows.Close()
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				t.Fatalf("scan tombstone: %v", err)
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("tombstone rows err: %v", err)
		}
		return ids
	}
	listGalleryIDs := func(accountID, tenantID string, hiddenOnly bool) []string {
		t.Helper()
		page, err := env.svc.ListGallery(ctx, ListGalleryInput{
			AccountID:  accountID,
			TenantID:   tenantID,
			Origin:     GalleryOriginAll,
			HiddenOnly: hiddenOnly,
			Limit:      50,
		})
		if err != nil {
			t.Fatalf("ListGallery(%s, %s, hiddenOnly=%v): %v", accountID, tenantID, hiddenOnly, err)
		}
		ids := make([]string, 0, len(page.Items))
		for _, item := range page.Items {
			ids = append(ids, item.DocumentVersionID)
		}
		slices.Sort(ids)
		return ids
	}

	baseTime := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
	pngBytes := encodeTestPNG(t, 240, 180)

	// 1. Exact Chaos QA #2995 reproduction:
	// HideGalleryItem(v) -> Trash(doc) -> RestoreAllGallery -> assert restoredCount=0 and
	// tombstone preserved -> Restore(doc) -> ListGallery must NOT resurrect hidden image.
	vTrashedOnly := env.putAndPostImage("msg_2995_trashed_only", env.roomPrivA, false, "trashed-only.png", "image/png", pngBytes, baseTime.Add(1*time.Minute), 1)
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID:         env.accountA,
		TenantID:          env.tenantID,
		DocumentVersionID: vTrashedOnly.DocumentVersionID,
	}); err != nil {
		t.Fatalf("hide vTrashedOnly: %v", err)
	}
	if err := env.svc.Trash(ctx, TrashDocumentInput{
		AccountID:  env.accountA,
		DocumentID: vTrashedOnly.DocumentID,
	}); err != nil {
		t.Fatalf("Trash(vTrashedOnly): %v", err)
	}

	raTrashedOnly, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	})
	if err != nil || raTrashedOnly.RestoredCount != 0 {
		t.Fatalf("RestoreAllGallery on trashed-only hidden item=%+v err=%v want restoredCount=0", raTrashedOnly, err)
	}
	if got := listTombstones(env.accountA, env.tenantID); !slices.Equal(got, []string{vTrashedOnly.DocumentVersionID}) {
		t.Fatalf("tombstones after RestoreAllGallery on trashed doc=%v want [%s]", got, vTrashedOnly.DocumentVersionID)
	}

	if err := env.svc.Restore(ctx, RestoreDocumentInput{
		AccountID:  env.accountA,
		DocumentID: vTrashedOnly.DocumentID,
	}); err != nil {
		t.Fatalf("Restore(vTrashedOnly): %v", err)
	}
	if slices.Contains(listGalleryIDs(env.accountA, env.tenantID, false), vTrashedOnly.DocumentVersionID) {
		t.Fatal("hidden image resurfaced in visible gallery after document restore from trash")
	}
	if got := listGalleryIDs(env.accountA, env.tenantID, true); !slices.Equal(got, []string{vTrashedOnly.DocumentVersionID}) {
		t.Fatalf("hidden gallery after document restore=%v want [%s]", got, vTrashedOnly.DocumentVersionID)
	}

	// Restoring all now (after document is active again) cleanly deletes the tombstone and restores visibility.
	raAfterDocRestore, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	})
	if err != nil || raAfterDocRestore.RestoredCount != 1 {
		t.Fatalf("RestoreAllGallery after document restore=%+v err=%v want 1", raAfterDocRestore, err)
	}
	if got := listTombstones(env.accountA, env.tenantID); len(got) != 0 {
		t.Fatalf("tombstones after active RestoreAllGallery=%v want empty", got)
	}
	if !slices.Contains(listGalleryIDs(env.accountA, env.tenantID, false), vTrashedOnly.DocumentVersionID) {
		t.Fatal("active image did not reappear in visible gallery after RestoreAllGallery")
	}

	// 2. Mixed active + trashed docs:
	// RestoreAllGallery deletes ONLY the active doc's tombstone, preserves the trashed doc's tombstone,
	// and restoring the trashed doc keeps its hidden image hidden.
	vActive := env.putAndPostImage("msg_2995_active", env.roomPrivA, false, "active.png", "image/png", pngBytes, baseTime.Add(2*time.Minute), 2)
	vMixedTrashed := env.putAndPostImage("msg_2995_mixed_trashed", env.roomPrivA, false, "mixed-trashed.png", "image/png", pngBytes, baseTime.Add(3*time.Minute), 3)
	for _, verID := range []string{vActive.DocumentVersionID, vMixedTrashed.DocumentVersionID} {
		if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
			AccountID:         env.accountA,
			TenantID:          env.tenantID,
			DocumentVersionID: verID,
		}); err != nil {
			t.Fatalf("hide %s: %v", verID, err)
		}
	}
	if err := env.svc.Trash(ctx, TrashDocumentInput{
		AccountID:  env.accountA,
		DocumentID: vMixedTrashed.DocumentID,
	}); err != nil {
		t.Fatalf("Trash(vMixedTrashed): %v", err)
	}

	raMixed, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	})
	if err != nil || raMixed.RestoredCount != 1 {
		t.Fatalf("RestoreAllGallery on mixed active+trashed=%+v err=%v want 1", raMixed, err)
	}
	if got := listTombstones(env.accountA, env.tenantID); !slices.Equal(got, []string{vMixedTrashed.DocumentVersionID}) {
		t.Fatalf("remaining tombstones after mixed RestoreAllGallery=%v want [%s]", got, vMixedTrashed.DocumentVersionID)
	}
	if !slices.Contains(listGalleryIDs(env.accountA, env.tenantID, false), vActive.DocumentVersionID) {
		t.Fatal("vActive did not reappear in visible gallery after mixed RestoreAllGallery")
	}
	// Second RestoreAllGallery returns 0 and still preserves vMixedTrashed's tombstone.
	raMixedRepeat, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	})
	if err != nil || raMixedRepeat.RestoredCount != 0 {
		t.Fatalf("repeat RestoreAllGallery=%+v err=%v want 0", raMixedRepeat, err)
	}
	if got := listTombstones(env.accountA, env.tenantID); !slices.Equal(got, []string{vMixedTrashed.DocumentVersionID}) {
		t.Fatalf("tombstones after repeat RestoreAllGallery=%v want [%s]", got, vMixedTrashed.DocumentVersionID)
	}
	if err := env.svc.Restore(ctx, RestoreDocumentInput{
		AccountID:  env.accountA,
		DocumentID: vMixedTrashed.DocumentID,
	}); err != nil {
		t.Fatalf("Restore(vMixedTrashed): %v", err)
	}
	if slices.Contains(listGalleryIDs(env.accountA, env.tenantID, false), vMixedTrashed.DocumentVersionID) {
		t.Fatal("vMixedTrashed resurfaced after document restore from trash")
	}
	// Clean up Alice's hidden tombstone before parity and multi-tenant checks.
	if _, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	}); err != nil {
		t.Fatalf("cleanup alice tombstones: %v", err)
	}

	// 3. Revoked direct-collaborator share AND revoked room membership:
	// Bob accesses a shared doc via direct collaborator grant only (no room binding).
	// When that share is revoked, RestoreAllGallery restores only Bob's still-accessible
	// hidden item and preserves the revoked-share tombstone; re-granting keeps it hidden.
	vBobActive := env.putAndPostImage("msg_2995_bob_active", env.roomPub, false, "bob-active.png", "image/png", pngBytes, baseTime.Add(4*time.Minute), 4)
	vBobShare := env.putAndPostImage("msg_2995_bob_share", env.roomPub, false, "bob-share.png", "image/png", pngBytes, baseTime.Add(5*time.Minute), 5)
	// Remove the automatic room binding on vBobShare and grant Bob direct-collaborator access instead.
	mustExec(`DELETE FROM document_context_bindings WHERE tenant_id = $1 AND document_id = $2`, env.tenantID, vBobShare.DocumentID)
	mustExec(`INSERT INTO document_direct_collaborators(
		id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version, revoked_at
	) VALUES('dc_2995_bob_share', $1, $2, $3, 'viewer', 'active', $4, 1, NULL)`,
		env.tenantID, vBobShare.DocumentID, env.actorB, env.actorA)

	for _, verID := range []string{vBobActive.DocumentVersionID, vBobShare.DocumentVersionID} {
		if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
			AccountID:         env.accountB,
			TenantID:          env.tenantID,
			DocumentVersionID: verID,
		}); err != nil {
			t.Fatalf("bob hide %s: %v", verID, err)
		}
	}
	// Revoke Bob's direct collaborator grant on vBobShare while Bob stays in roomPub.
	mustExec(`UPDATE document_direct_collaborators SET status = 'revoked', revoked_at = now() WHERE id = 'dc_2995_bob_share'`)

	bobRevokedShareRA, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB,
		TenantID:  env.tenantID,
	})
	if err != nil || bobRevokedShareRA.RestoredCount != 1 {
		t.Fatalf("bob RestoreAllGallery with 1 active + 1 revoked share=%+v err=%v want 1", bobRevokedShareRA, err)
	}
	if got := listTombstones(env.accountB, env.tenantID); !slices.Equal(got, []string{vBobShare.DocumentVersionID}) {
		t.Fatalf("bob tombstones after revoked-share RestoreAllGallery=%v want [%s]", got, vBobShare.DocumentVersionID)
	}
	if !slices.Contains(listGalleryIDs(env.accountB, env.tenantID, false), vBobActive.DocumentVersionID) {
		t.Fatal("vBobActive did not reappear for Bob after RestoreAllGallery")
	}
	// Re-grant direct collaborator access: vBobShare must remain hidden, not resurface.
	mustExec(`UPDATE document_direct_collaborators SET status = 'active', revoked_at = NULL WHERE id = 'dc_2995_bob_share'`)
	if slices.Contains(listGalleryIDs(env.accountB, env.tenantID, false), vBobShare.DocumentVersionID) {
		t.Fatal("vBobShare resurfaced after direct collaborator re-grant")
	}
	if got := listGalleryIDs(env.accountB, env.tenantID, true); !slices.Equal(got, []string{vBobShare.DocumentVersionID}) {
		t.Fatalf("bob hidden gallery after share re-grant=%v want [%s]", got, vBobShare.DocumentVersionID)
	}

	// Revoke Bob's room membership in roomPub while vBobShare is still hidden:
	// RestoreAllGallery must return 0 and preserve vBobShare's tombstone; re-adding Bob keeps it hidden.
	mustExec(`DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, env.roomPub, env.actorB)
	bobRevokedRoomRA, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB,
		TenantID:  env.tenantID,
	})
	if err != nil || bobRevokedRoomRA.RestoredCount != 0 {
		t.Fatalf("bob RestoreAllGallery after room removal=%+v err=%v want 0", bobRevokedRoomRA, err)
	}
	if got := listTombstones(env.accountB, env.tenantID); !slices.Equal(got, []string{vBobShare.DocumentVersionID}) {
		t.Fatalf("bob tombstones after room removal RestoreAllGallery=%v want [%s]", got, vBobShare.DocumentVersionID)
	}
	mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
		VALUES($1, $2, $3, 'member', $4, 'epoch_2995_readd_bob')`,
		env.roomPub, env.tenantID, env.actorB, env.actorA)
	if slices.Contains(listGalleryIDs(env.accountB, env.tenantID, false), vBobShare.DocumentVersionID) {
		t.Fatal("vBobShare resurfaced after Bob was re-added to room")
	}

	// 4. Multi-tenant and cross-account isolation:
	// Restoring all for Alice in Tenant 1 MUST NOT delete Carol's tombstone in Tenant 2,
	// a same-account cross-tenant tombstone in Tenant 2, or Bob's tombstone in Tenant 1.
	tenant2 := "tenant_2995_t2"
	accountC := "account_2995_c"
	actorCT2 := "actor_2995_c_t2"
	roomT2 := "room_2995_t2"
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES($1, 'carol-2995@example.test', 'hash_c_2995')`, accountC)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
		VALUES($1, $2, 'human', 'Carol T2', $3, NULL)`, actorCT2, tenant2, accountC)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		VALUES($1, $2, 'Carol T2 Room', $3)`, roomT2, tenant2, actorCT2)
	mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
		VALUES($1, $2, $3, 'member', $3, 'epoch_2995_t2_c')`, roomT2, tenant2, actorCT2)
	envT2 := &gallerySeedEnv{
		t:        t,
		ctx:      ctx,
		pool:     pool,
		objects:  env.objects,
		svc:      env.svc,
		tenantID: tenant2,
		accountA: accountC,
		actorA:   actorCT2,
		roomPub:  roomT2,
	}
	vCarolT2 := envT2.putAndPostImage("msg_2995_carol_t2", roomT2, false, "carol-t2.png", "image/png", pngBytes, baseTime.Add(6*time.Minute), 6)
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID:         accountC,
		TenantID:          tenant2,
		DocumentVersionID: vCarolT2.DocumentVersionID,
	}); err != nil {
		t.Fatalf("carol hide T2 image: %v", err)
	}
	// Also seed a same-account (accountA) tombstone under Tenant 2 to prove tenant_id scoping directly.
	mustExec(`INSERT INTO gallery_hidden_items(account_id, tenant_id, document_version_id) VALUES($1, $2, $3)`,
		env.accountA, tenant2, vCarolT2.DocumentVersionID)
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID:         env.accountA,
		TenantID:          env.tenantID,
		DocumentVersionID: vActive.DocumentVersionID,
	}); err != nil {
		t.Fatalf("alice hide T1 image: %v", err)
	}

	aliceT1RA, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountA,
		TenantID:  env.tenantID,
	})
	if err != nil || aliceT1RA.RestoredCount != 1 {
		t.Fatalf("alice T1 RestoreAllGallery=%+v err=%v want 1", aliceT1RA, err)
	}
	if got := listTombstones(accountC, tenant2); !slices.Equal(got, []string{vCarolT2.DocumentVersionID}) {
		t.Fatalf("carol T2 tombstone leaked across tenant restore-all: got=%v want [%s]", got, vCarolT2.DocumentVersionID)
	}
	if got := listTombstones(env.accountA, tenant2); !slices.Equal(got, []string{vCarolT2.DocumentVersionID}) {
		t.Fatalf("same-account cross-tenant tombstone leaked across tenant restore-all: got=%v want [%s]", got, vCarolT2.DocumentVersionID)
	}
	if got := listTombstones(env.accountB, env.tenantID); !slices.Equal(got, []string{vBobShare.DocumentVersionID}) {
		t.Fatalf("bob T1 tombstone leaked across account restore-all: got=%v want [%s]", got, vBobShare.DocumentVersionID)
	}

	// 5. Direct UI-CLI parity assertion between Web RestoreAllGallery and CLI RestoreAllAgentGallery:
	// On an identical mixed state (1 active accessible + 1 trashed + 1 revoked share),
	// both endpoints must return identical RestoredCount, leave identical surviving tombstones,
	// and expose identical visible gallery items.
	vParityActive := env.putAndPostImage("msg_2995_parity_active", env.roomPub, false, "parity-active.png", "image/png", pngBytes, baseTime.Add(7*time.Minute), 7)
	vParityTrashed := env.putAndPostImage("msg_2995_parity_trashed", env.roomPub, false, "parity-trashed.png", "image/png", pngBytes, baseTime.Add(8*time.Minute), 8)
	vParityRevoked := env.putAndPostImage("msg_2995_parity_revoked", env.roomPub, false, "parity-revoked.png", "image/png", pngBytes, baseTime.Add(9*time.Minute), 9)
	mustExec(`DELETE FROM document_context_bindings WHERE tenant_id = $1 AND document_id = $2`, env.tenantID, vParityRevoked.DocumentID)
	mustExec(`INSERT INTO document_direct_collaborators(
		id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version, revoked_at
	) VALUES('dc_2995_parity_revoked', $1, $2, $3, 'viewer', 'active', $4, 1, NULL)`,
		env.tenantID, vParityRevoked.DocumentID, env.actorB, env.actorA)

	// Clear Bob's earlier vBobShare tombstone so Bob starts from a clean slate.
	if _, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB,
		TenantID:  env.tenantID,
	}); err != nil {
		t.Fatalf("clear bob prior tombstones: %v", err)
	}

	setupParityState := func() {
		t.Helper()
		mustExec(`DELETE FROM gallery_hidden_items WHERE account_id = $1 AND tenant_id = $2`, env.accountB, env.tenantID)
		if err := env.svc.Restore(ctx, RestoreDocumentInput{
			AccountID:  env.accountA,
			DocumentID: vParityTrashed.DocumentID,
		}); err != nil {
			t.Fatalf("parity restore %s: %v", vParityTrashed.DocumentID, err)
		}
		mustExec(`UPDATE document_context_bindings SET status = 'active', access_epoch = access_epoch + 1, updated_at = clock_timestamp() WHERE tenant_id = $1 AND document_id = $2 AND status <> 'active'`, env.tenantID, vParityTrashed.DocumentID)
		mustExec(`UPDATE document_direct_collaborators SET status = 'active', revoked_at = NULL WHERE id = 'dc_2995_parity_revoked'`)
		for _, verID := range []string{vParityActive.DocumentVersionID, vParityTrashed.DocumentVersionID, vParityRevoked.DocumentVersionID} {
			if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
				AccountID:         env.accountB,
				TenantID:          env.tenantID,
				DocumentVersionID: verID,
			}); err != nil {
				t.Fatalf("parity hide %s: %v", verID, err)
			}
		}
		if err := env.svc.Trash(ctx, TrashDocumentInput{
			AccountID:  env.accountA,
			DocumentID: vParityTrashed.DocumentID,
		}); err != nil {
			t.Fatalf("parity trash %s: %v", vParityTrashed.DocumentID, err)
		}
		mustExec(`UPDATE document_direct_collaborators SET status = 'revoked', revoked_at = now() WHERE id = 'dc_2995_parity_revoked'`)
	}

	setupParityState()
	agentRes, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
		AccountID:   env.accountB,
		TenantID:    env.tenantID,
		OperationID: "op_2995_parity_agent",
	})
	if err != nil {
		t.Fatalf("RestoreAllAgentGallery parity: %v", err)
	}
	agentTombstones := listTombstones(env.accountB, env.tenantID)
	agentVisible := listGalleryIDs(env.accountB, env.tenantID, false)

	setupParityState()
	webRes, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB,
		TenantID:  env.tenantID,
	})
	if err != nil {
		t.Fatalf("RestoreAllGallery parity: %v", err)
	}
	webTombstones := listTombstones(env.accountB, env.tenantID)
	webVisible := listGalleryIDs(env.accountB, env.tenantID, false)

	wantSurviving := []string{vParityTrashed.DocumentVersionID, vParityRevoked.DocumentVersionID}
	slices.Sort(wantSurviving)
	if agentRes.RestoredCount != 1 || webRes.RestoredCount != agentRes.RestoredCount {
		t.Fatalf("UI-CLI parity restoredCount mismatch: web=%d agent=%d want 1", webRes.RestoredCount, agentRes.RestoredCount)
	}
	if !slices.Equal(webTombstones, agentTombstones) || !slices.Equal(webTombstones, wantSurviving) {
		t.Fatalf("UI-CLI parity tombstones mismatch: web=%v agent=%v want=%v", webTombstones, agentTombstones, wantSurviving)
	}
	if !slices.Equal(webVisible, agentVisible) {
		t.Fatalf("UI-CLI parity visible items mismatch: web=%v agent=%v", webVisible, agentVisible)
	}
}
