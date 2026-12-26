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
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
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
	// Bob restore-all returns 0 (does not leak existence of revoked hidden items) and cleans stale tombstones.
	bobRevokedRestoreAll, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{
		AccountID: env.accountB, TenantID: env.tenantID,
	})
	if err != nil || bobRevokedRestoreAll.RestoredCount != 0 {
		t.Fatalf("bob restore-all after revoke=%+v err=%v want 0", bobRevokedRestoreAll, err)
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
