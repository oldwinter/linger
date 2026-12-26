package integration_test

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	stdimage "image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func encodeGalleryIntegrationPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := stdimage.NewRGBA(stdimage.Rect(0, 0, width, height))
	img.Set(0, 0, color.RGBA{R: 48, G: 140, B: 220, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestLibraryGalleryRestorePublicHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := t.Context()

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(pool.Close)

	application, err := newIntegrationApp(ctx, config.ForTest(func(c *config.Config) {
		c.ArtifactStorageRoot = artifactRoot
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.CookieSecure = false
	}))
	if err != nil {
		t.Fatalf("new app: %v", err)
	}
	t.Cleanup(application.Close)

	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server, application: application, artifactRoot: artifactRoot}

	// Add a second human member (Bob) in acmeTenant for multi-account & revocation HTTP checks.
	const bobPassword = "bob-gallery-password-123"
	bobHash, err := account.HashPassword(bobPassword)
	if err != nil {
		t.Fatalf("hash bob password: %v", err)
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES('account_gallery_bob', 'bob-gallery@example.com', $1)`, bobHash)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES('actor_acme_gallery_bob', $1, 'human', 'Bob Gallery', 'account_gallery_bob')`, acmeTenant)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
		('room_gallery_http_shared', $1, 'Gallery Shared Room', 'actor_acme_alice'),
		('room_gallery_http_private', $1, 'Gallery Private Room', 'actor_acme_alice')`, acmeTenant)
	for _, m := range [][2]string{
		{"room_gallery_http_shared", "actor_acme_alice"},
		{"room_gallery_http_shared", "actor_acme_gallery_bob"},
		{"room_gallery_http_private", "actor_acme_alice"},
	} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES($1, $2, $3, 'member', 'actor_acme_alice', $4)`,
			m[0], acmeTenant, m[1], "epoch_gallery_"+m[0]+"_"+m[1])
	}

	objects, err := artifactstore.NewLocalStore(artifactRoot, 32<<20)
	if err != nil {
		t.Fatalf("new local artifact store: %v", err)
	}
	docSvc := document.NewWithObjectStore(pool, objects)

	seedImage := func(msgID, roomID, filename string, createdAt time.Time) document.MessageAttachmentDocument {
		t.Helper()
		payload := encodeGalleryIntegrationPNG(t, 320, 240)
		obj, err := objects.Put(ctx, bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("put object %s: %v", filename, err)
		}
		sha := hex.EncodeToString(obj.SHA256[:])
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		doc, err := docSvc.CreateMessageAttachmentTx(ctx, tx, document.CreateMessageAttachmentInput{
			TenantID:             acmeTenant,
			RoomID:               roomID,
			ActorID:              "actor_acme_alice",
			UploadID:             obj.Key,
			Filename:             filename,
			RepresentationFormat: "binary",
			MediaType:            "image/png",
			ObjectKey:            obj.Key,
			SizeBytes:            obj.Size,
			SHA256:               sha,
		})
		if err != nil {
			t.Fatalf("CreateMessageAttachmentTx(%s): %v", filename, err)
		}
		segmentsJSON, _ := json.Marshal([]map[string]any{{
			"type":         "document",
			"content":      filename,
			"document_id":  doc.DocumentID,
			"presentation": "card",
		}})
		attachmentsJSON, _ := json.Marshal([]map[string]any{{
			"id":                  "att_" + msgID,
			"document_id":         doc.DocumentID,
			"document_version_id": doc.DocumentVersionID,
			"filename":            filename,
			"media_type":          "image/png",
			"size_bytes":          obj.Size,
			"sha256":              sha,
		}})
		if _, err := tx.Exec(ctx, `INSERT INTO messages(
			id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments
		) VALUES($1, $2, $3, 'actor_acme_alice', $4, $5, $6::jsonb, $7::jsonb)`,
			msgID, acmeTenant, roomID, filename, createdAt, string(segmentsJSON), string(attachmentsJSON)); err != nil {
			t.Fatalf("insert message %s: %v", msgID, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit %s: %v", msgID, err)
		}
		return doc
	}

	baseTime := time.Date(2026, 12, 26, 3, 0, 0, 0, time.UTC)
	sharedDoc := seedImage("msg_gal_http_shared", "room_gallery_http_shared", "shared-canvas.png", baseTime.Add(1*time.Minute))
	privateDoc := seedImage("msg_gal_http_private", "room_gallery_http_private", "private-draft.png", baseTime.Add(2*time.Minute))

	alice := env.login("alice", alicePassword)
	bob := env.login("bob-gallery@example.com", bobPassword)

	type galleryPageResponse struct {
		Items []struct {
			DocumentVersionID string `json:"document_version_id"`
			Filename          string `json:"filename"`
		} `json:"items"`
		TotalCount  int  `json:"total_count"`
		HiddenCount *int `json:"hidden_count"`
	}
	type restoreResponse struct {
		DocumentVersionID string `json:"document_version_id"`
		Restored          bool   `json:"restored"`
	}
	type restoreAllResponse struct {
		RestoredCount int `json:"restored_count"`
	}
	type clearResponse struct {
		HiddenCount int `json:"hidden_count"`
	}

	basePath := "/v0/tenants/" + acmeTenant + "/library/gallery"

	// Invalid hidden_only returns 400.
	status, _, body := env.request(alice, http.MethodGet, basePath+"?hidden_only=notabool", nil, "")
	if status != http.StatusBadRequest {
		t.Fatalf("invalid hidden_only status=%d want 400 body=%s", status, body)
	}

	// Initial GET returns 2 items and hidden_count=0.
	status, _, body = env.request(alice, http.MethodGet, basePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("initial list status=%d body=%s", status, body)
	}
	var page galleryPageResponse
	decode(t, body, &page)
	if page.TotalCount != 2 || len(page.Items) != 2 || page.HiddenCount == nil || *page.HiddenCount != 0 {
		t.Fatalf("initial page=%+v want total=2 hidden_count=0", page)
	}

	// Hide sharedDoc -> disappears from default list, appears in hidden_only=true, hidden_count=1.
	status, _, body = env.request(alice, http.MethodDelete, basePath+"/"+sharedDoc.DocumentVersionID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("hide status=%d want 204 body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, basePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list after hide status=%d body=%s", status, body)
	}
	decode(t, body, &page)
	if page.TotalCount != 1 || page.HiddenCount == nil || *page.HiddenCount != 1 || page.Items[0].DocumentVersionID != privateDoc.DocumentVersionID {
		t.Fatalf("after hide page=%+v want total=1 hidden=1 item=%s", page, privateDoc.DocumentVersionID)
	}
	status, _, body = env.request(alice, http.MethodGet, basePath+"?hidden_only=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("hidden_only list status=%d body=%s", status, body)
	}
	decode(t, body, &page)
	if page.TotalCount != 1 || page.HiddenCount == nil || *page.HiddenCount != 1 || page.Items[0].DocumentVersionID != sharedDoc.DocumentVersionID {
		t.Fatalf("hidden_only page=%+v want total=1 hidden=1 item=%s", page, sharedDoc.DocumentVersionID)
	}

	// Single restore -> restored=true, second call -> restored=false.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/"+sharedDoc.DocumentVersionID+"/restore", nil, "")
	if status != http.StatusOK {
		t.Fatalf("restore 1 status=%d body=%s", status, body)
	}
	var restoreRes restoreResponse
	decode(t, body, &restoreRes)
	if !restoreRes.Restored || restoreRes.DocumentVersionID != sharedDoc.DocumentVersionID {
		t.Fatalf("restore 1=%+v want restored=true", restoreRes)
	}
	status, _, body = env.request(alice, http.MethodPost, basePath+"/"+sharedDoc.DocumentVersionID+"/restore", nil, "")
	if status != http.StatusOK {
		t.Fatalf("restore 2 status=%d body=%s", status, body)
	}
	decode(t, body, &restoreRes)
	if restoreRes.Restored || restoreRes.DocumentVersionID != sharedDoc.DocumentVersionID {
		t.Fatalf("restore 2=%+v want restored=false", restoreRes)
	}

	// Clear -> hidden_only=true sees 2 -> restore-all returns 2 -> second restore-all returns 0.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/clear", map[string]any{"origin": "all"}, "")
	if status != http.StatusOK {
		t.Fatalf("clear status=%d body=%s", status, body)
	}
	var clearRes clearResponse
	decode(t, body, &clearRes)
	if clearRes.HiddenCount != 2 {
		t.Fatalf("clear hidden_count=%d want 2", clearRes.HiddenCount)
	}
	status, _, body = env.request(alice, http.MethodGet, basePath+"?hidden_only=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("hidden_only after clear status=%d body=%s", status, body)
	}
	decode(t, body, &page)
	if page.TotalCount != 2 || page.HiddenCount == nil || *page.HiddenCount != 2 || len(page.Items) != 2 {
		t.Fatalf("hidden_only after clear=%+v want 2", page)
	}
	status, _, body = env.request(alice, http.MethodPost, basePath+"/restore-all", nil, "")
	if status != http.StatusOK {
		t.Fatalf("restore-all 1 status=%d body=%s", status, body)
	}
	var restoreAllRes restoreAllResponse
	decode(t, body, &restoreAllRes)
	if restoreAllRes.RestoredCount != 2 {
		t.Fatalf("restore-all 1=%+v want 2", restoreAllRes)
	}
	status, _, body = env.request(alice, http.MethodPost, basePath+"/restore-all", nil, "")
	if status != http.StatusOK {
		t.Fatalf("restore-all 2 status=%d body=%s", status, body)
	}
	decode(t, body, &restoreAllRes)
	if restoreAllRes.RestoredCount != 0 {
		t.Fatalf("restore-all 2=%+v want 0", restoreAllRes)
	}

	// Unauthorized restore (Bob on Alice's private image) returns 404 Fail-Closed.
	status, _, body = env.request(bob, http.MethodPost, basePath+"/"+privateDoc.DocumentVersionID+"/restore", nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("bob restore private status=%d want 404 body=%s", status, body)
	}

	// Bob hides sharedDoc, then loses room membership -> hidden_only, hidden_count, restore, restore-all all fail closed.
	status, _, body = env.request(bob, http.MethodDelete, basePath+"/"+sharedDoc.DocumentVersionID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("bob hide shared status=%d want 204 body=%s", status, body)
	}
	mustExec(`DELETE FROM room_members WHERE room_id='room_gallery_http_shared' AND actor_id='actor_acme_gallery_bob'`)

	status, _, body = env.request(bob, http.MethodGet, basePath+"?hidden_only=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("bob hidden_only after revoke status=%d body=%s", status, body)
	}
	decode(t, body, &page)
	if page.TotalCount != 0 || len(page.Items) != 0 || page.HiddenCount == nil || *page.HiddenCount != 0 {
		t.Fatalf("bob hidden_only after revoke=%+v want 0", page)
	}
	status, _, body = env.request(bob, http.MethodPost, basePath+"/"+sharedDoc.DocumentVersionID+"/restore", nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("bob restore revoked status=%d want 404 body=%s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPost, basePath+"/restore-all", nil, "")
	if status != http.StatusOK {
		t.Fatalf("bob restore-all revoked status=%d body=%s", status, body)
	}
	decode(t, body, &restoreAllRes)
	if restoreAllRes.RestoredCount != 0 {
		t.Fatalf("bob restore-all revoked=%+v want 0", restoreAllRes)
	}

	// Sanity check: Alice's gallery is completely unaffected by Bob's hide and restore-all.
	status, _, body = env.request(alice, http.MethodGet, basePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("alice final list status=%d body=%s", status, body)
	}
	decode(t, body, &page)
	if page.TotalCount != 2 || page.HiddenCount == nil || *page.HiddenCount != 0 {
		t.Fatalf("alice final page=%+v want total=2 hidden=0", page)
	}
}
